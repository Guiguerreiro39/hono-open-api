import { text, timestamp } from "drizzle-orm/pg-core";

export function uuidPk() {
  return text()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());
}

export function timestamps() {
  return {
    createdAt: timestamp({ withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp({ withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  };
}
