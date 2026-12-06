'use strict';

/**
 * Self-service account deletion.
 *
 * Lifecycle:
 *  1. The user deletes their account (password confirmation). The account is
 *     restricted immediately: every session and device token is revoked and the
 *     users row is soft-deleted, so it can no longer log in, refresh, reset its
 *     password or be reactivated. Its email/phone cannot be used to register a
 *     new account while the deleted record is retained.
 *  2. For the retention window (default 3 months) the account and all its
 *     activity (orders, payments, reviews, support tickets, addresses, ...) stay
 *     in the database. Only admins can see it, via /admin/deleted-users.
 *  3. Once `purgeAfter` has passed, the purge worker permanently removes the
 *     user and every row that belongs to them.
 */
const { Op } = require('sequelize');
const config = require('../config');
const logger = require('../utils/logger');
const AppError = require('../utils/AppError');
const { escapeLike } = require('../utils/sanitize');
const { ROLES, ORDER_STATUS } = require('../config/constants');
const {
  sequelize, User, AuthToken, DeviceToken, Address, Cart, CartItem, Order, OrderItem,
  OrderStatusHistory, Transaction, Review, SupportTicket, SupportMessage, Notification,
  CouponAssignment
} = require('../models');
const emailService = require('./email.service');
const { fanOutToAdmins, NOTIFICATION_TYPE, RESOURCE_TYPE } = require('./notification.service');

/** Orders that are paid and still being fulfilled — deleting mid-delivery is refused. */
const IN_FLIGHT_ORDER_STATUSES = [
  ORDER_STATUS.PAID,
  ORDER_STATUS.PROCESSING,
  ORDER_STATUS.READY_FOR_DELIVERY,
  ORDER_STATUS.OUT_FOR_DELIVERY
];

const addMonths = (date, months) => {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
};

/** Soft-deleted accounts that went through self-service deletion. */
const deletedWhere = extra => ({
  deletedAt: { [Op.ne]: null },
  deletionRequestedAt: { [Op.ne]: null },
  ...extra
});

/** Admin-facing shape of a deleted account. */
const toDeletedJSON = user => ({
  ...user.toPublicJSON(),
  deletedAt: user.deletedAt,
  deletionRequestedAt: user.deletionRequestedAt,
  deletionReason: user.deletionReason || null,
  purgeAfter: user.purgeAfter
});

// --------------------------------------------------------------------------
// User: request deletion
// --------------------------------------------------------------------------

const requestDeletion = async ({ userId, password, reason, ipAddress, userAgent }) => {
  const now = new Date();
  const purgeAfter = addMonths(now, config.accountDeletion.retentionMonths);

  const user = await sequelize.transaction(async transaction => {
    const account = await User.scope('withPassword').findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!account) throw AppError.notFound('Account not found.');
    if (account.role === ROLES.ADMIN) {
      throw AppError.forbidden('Administrator accounts cannot be deleted from the app.');
    }
    if (!(await account.verifyPassword(password))) {
      throw AppError.unauthorized('Incorrect password.', { code: 'INVALID_PASSWORD' });
    }

    const inFlight = await Order.count({
      where: { userId, status: { [Op.in]: IN_FLIGHT_ORDER_STATUSES } },
      transaction
    });
    if (inFlight > 0) {
      throw AppError.conflict(
        'You have orders that are still being processed or delivered. Please wait until they are completed before deleting your account.',
        { code: 'ORDERS_IN_PROGRESS' }
      );
    }

    await account.update({
      isActive: false,
      tokensValidFrom: now,
      deletionRequestedAt: now,
      deletionReason: reason ? String(reason).slice(0, 500) : null,
      purgeAfter
    }, { transaction });

    // Revoke every session / pending code and stop push notifications.
    await AuthToken.destroy({ where: { userId }, transaction });
    await DeviceToken.destroy({ where: { userId }, transaction });

    // Soft delete: hides the account from every normal query (login, refresh,
    // password reset, admin user list) while keeping the data for admins.
    await account.destroy({ transaction });
    return account;
  });

  logger.info('Account deletion requested', { userId, purgeAfter: purgeAfter.toISOString(), ipAddress, userAgent });

  emailService.sendAsync({
    to: user.email,
    type: 'account_deleted',
    params: { name: user.fullName, purgeAfter: purgeAfter.toISOString() }
  });

  await fanOutToAdmins({
    type: NOTIFICATION_TYPE.ACCOUNT_DELETION_REQUESTED,
    title: 'Account deleted by user',
    message: `${user.fullName} (${user.email}) deleted their account. Their data will be permanently removed on ${purgeAfter.toISOString().slice(0, 10)}.`,
    resourceType: RESOURCE_TYPE.USER,
    resourceId: user.id,
    data: { userEmail: user.email, purgeAfter: purgeAfter.toISOString(), reason: user.deletionReason || null }
  });

  return { deletedAt: user.deletedAt, purgeAfter };
};

/**
 * True when the email or phone belongs to a deleted account that is still
 * within its retention window (such accounts cannot be re-registered).
 */
const isPendingDeletion = async ({ email, phone }) => {
  const or = [];
  if (email) or.push({ email: String(email).trim().toLowerCase() });
  if (phone) or.push({ phone });
  if (!or.length) return false;
  const count = await User.count({ where: deletedWhere({ [Op.or]: or }), paranoid: false });
  return count > 0;
};

// --------------------------------------------------------------------------
// Admin: view deleted accounts
// --------------------------------------------------------------------------

const listDeletedUsers = async ({ page, limit, search }) => {
  const extra = {};
  if (search) {
    const term = `%${escapeLike(search)}%`;
    extra[Op.or] = [
      { fullName: { [Op.iLike]: term } },
      { email: { [Op.iLike]: term } },
      { phone: { [Op.iLike]: term } }
    ];
  }
  const result = await User.findAndCountAll({
    where: deletedWhere(extra),
    paranoid: false,
    order: [['deletionRequestedAt', 'DESC']],
    offset: (page - 1) * limit,
    limit
  });
  return { count: result.count, rows: result.rows.map(toDeletedJSON) };
};

/** Everything stored for a deleted account. */
const getDeletedUser = async userId => {
  const user = await User.findOne({ where: deletedWhere({ id: userId }), paranoid: false });
  if (!user) throw AppError.notFound('Deleted user not found.');

  const [addresses, cart, orders, transactions, reviews, supportTickets, notifications, couponAssignments] = await Promise.all([
    Address.findAll({ where: { userId }, paranoid: false, order: [['createdAt', 'DESC']] }),
    Cart.findOne({ where: { userId }, include: [{ model: CartItem, as: 'items' }] }),
    Order.findAll({
      where: { userId },
      include: [
        { model: OrderItem, as: 'items' },
        { model: OrderStatusHistory, as: 'statusHistory' }
      ],
      order: [['createdAt', 'DESC']]
    }),
    Transaction.findAll({ where: { userId }, order: [['createdAt', 'DESC']] }),
    Review.findAll({ where: { userId }, paranoid: false, order: [['createdAt', 'DESC']] }),
    SupportTicket.findAll({
      where: { userId },
      include: [{ model: SupportMessage, as: 'messages' }],
      order: [['createdAt', 'DESC'], [{ model: SupportMessage, as: 'messages' }, 'createdAt', 'ASC']]
    }),
    Notification.findAll({ where: { userId }, order: [['createdAt', 'DESC']] }),
    CouponAssignment.findAll({ where: { userId }, order: [['createdAt', 'DESC']] })
  ]);

  return {
    user: toDeletedJSON(user),
    addresses,
    cart,
    orders,
    transactions,
    reviews,
    supportTickets,
    notifications,
    couponAssignments
  };
};

// --------------------------------------------------------------------------
// Purge (permanent removal after the retention window)
// --------------------------------------------------------------------------

/**
 * Permanently deletes one user and all of their data. Rows that reference the
 * user (or their orders/tickets) with ON DELETE RESTRICT are removed first;
 * everything else (addresses, cart, reviews, notifications, auth/device tokens,
 * coupon assignments, order items, status history) goes via ON DELETE CASCADE.
 */
const purgeUser = async userId => sequelize.transaction(async transaction => {
  const q = sql => sequelize.query(sql, { replacements: { userId }, transaction });
  await q(`DELETE FROM transactions
            WHERE "userId" = :userId
               OR "orderId" IN (SELECT id FROM orders WHERE "userId" = :userId)`);
  await q(`DELETE FROM support_messages
            WHERE "senderId" = :userId
               OR "ticketId" IN (SELECT id FROM support_tickets WHERE "userId" = :userId)`);
  await q('DELETE FROM support_tickets WHERE "userId" = :userId');
  await q('DELETE FROM orders WHERE "userId" = :userId');
  await q('DELETE FROM users WHERE id = :userId AND "deletionRequestedAt" IS NOT NULL');
});

/** Purges every deleted account whose retention window has expired. */
const purgeExpired = async () => {
  const due = await User.findAll({
    where: deletedWhere({ purgeAfter: { [Op.lte]: new Date() } }),
    paranoid: false,
    attributes: ['id'],
    limit: 100
  });

  let purged = 0;
  for (const { id } of due) {
    try {
      await purgeUser(id);
      purged += 1;
      logger.info('Deleted account purged', { userId: id });
    } catch (err) {
      logger.error('Failed to purge deleted account', { userId: id, message: err.message });
    }
  }
  return { due: due.length, purged };
};

let timer = null;
let running = false;

const tick = async () => {
  if (running) return;
  running = true;
  try {
    await purgeExpired();
  } catch (err) {
    logger.error('Account purge worker error', { message: err.message });
  } finally {
    running = false;
  }
};

const startWorker = () => {
  if (timer) return;
  tick();
  timer = setInterval(tick, config.accountDeletion.purgeIntervalMinutes * 60 * 1000);
  if (timer.unref) timer.unref();
};

const stopWorker = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

module.exports = {
  requestDeletion,
  isPendingDeletion,
  listDeletedUsers,
  getDeletedUser,
  purgeUser,
  purgeExpired,
  startWorker,
  stopWorker
};
