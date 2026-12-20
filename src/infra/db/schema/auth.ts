import { relations } from "drizzle-orm";
import { boolean, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { timestamps, uuidPk } from "../helpers";

export const user = pgTable("user", {
  id: uuidPk(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: boolean().notNull().default(false),
  image: text(),
  role: text().notNull().default("user"),
  banned: boolean().notNull().default(false),
  banReason: text(),
  banExpires: timestamp({ withTimezone: true, precision: 3 }),
  ...timestamps(),
});

export const session = pgTable("session", {
  id: uuidPk(),
  expiresAt: timestamp({ withTimezone: true, precision: 3 }).notNull(),
  token: text().notNull().unique(),
  ...timestamps(),
  ipAddress: text(),
  userAgent: text(),
  userId: text()
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  impersonatedBy: text(),
}, table => [
  index("session_user_id_idx").on(table.userId),
]);

export const account = pgTable("account", {
  id: uuidPk(),
  accountId: text().notNull(),
  providerId: text().notNull(),
  userId: text()
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text(),
  refreshToken: text(),
  idToken: text(),
  accessTokenExpiresAt: timestamp({ withTimezone: true, precision: 3 }),
  refreshTokenExpiresAt: timestamp({ withTimezone: true, precision: 3 }),
  scope: text(),
  password: text(),
  ...timestamps(),
}, table => [
  index("account_user_id_idx").on(table.userId),
]);

export const verification = pgTable("verification", {
  id: uuidPk(),
  identifier: text().notNull(),
  value: text().notNull(),
  expiresAt: timestamp({ withTimezone: true, precision: 3 }).notNull(),
  ...timestamps(),
}, table => [
  index("verification_identifier_idx").on(table.identifier),
]);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));
