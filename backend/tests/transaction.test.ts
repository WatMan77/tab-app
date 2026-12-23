import { describe, test, expect, afterAll, beforeAll, beforeEach } from "bun:test";
import request from "supertest";
import app from "../index";
import { db, initDb, clearDatabase } from "../src/database";
import { admin, createRandomAccount, createRandomProduct } from "./db_values";
import type { Transaction, Account, LogInformation, Product } from "@app/common";
import { redisClient, normalize } from "../src/utils";
import { faker } from "@faker-js/faker";

const accountAmount = 50;
const productAmount = 5;
let accounts: Account[] = [];
let products: Product[] = [];

beforeAll(() => {
    faker.seed(479407);
});

beforeEach(async () => {
    await clearDatabase();
    await redisClient.flushAll();
    await initDb();
    await clearDatabase();

    accounts = [
        ...new Map(
            Array.from({ length: accountAmount }, () => createRandomAccount()).map((acc) => [
                acc.username,
                acc,
            ]),
        ).values(),
    ];
    products = [
        ...new Map(
            Array.from({ length: productAmount }, () => createRandomProduct()).map((acc) => [
                acc.name,
                acc,
            ]),
        ).values(),
    ];

    for (const a of accounts) {
        const response = await request(app).post("/api/account").send(a).expect(201);
        a.id = response.body.id;
    }

    for (const p of products) {
        await db`
        INSERT INTO product ${db(p)}`;
    }
    // Add the admin to the database
    const hash = Bun.password.hashSync(admin.password);
    await db`
    INSERT INTO admin (username, hash)
    VALUES (${admin.username}, ${hash})
    `;
});

afterAll(() => {
    console.log("Ending it");
    //db.end()
});

describe("Transaction", () => {
    test("correct transaction for single user", async () => {
        for (const [i, account] of accounts.entries()) {
            const product = products[faker.number.int({ min: 0, max: products.length - 1 })];
            const amount = faker.number.int({ min: 1, max: 10 });
            const transaction: Transaction = {
                items: [{ name: product.name, amount }],
                users: [account],
            };
            await request(app).post("/api/transaction").send(transaction).expect(200);

            // Check that the logs have the transaction
            const logs = await request(app).get("/api/transaction").expect(200);

            const response: LogInformation = logs.body;
            const t_info = response.logs;
            expect(t_info).toHaveLength(i + 1);

            expect(t_info[i]).toHaveProperty("username");
            expect(t_info[i]).toHaveProperty("product_name");
            expect(t_info[i]).toHaveProperty("amount");
            expect(t_info[i]).toHaveProperty("transaction_date");

            // Check that the amount subtracted is correct
            const db_accounts = await request(app).get("/api/account/transactions").expect(200);

            const user: Account = db_accounts.body.find(
                (x: Account) => x.username === account.username,
            );
            expect(user).toBeDefined();
            expect(user.balance).toBe(account.balance! - product.pricein * amount);
        }
    });

    test("many users, many different products", async () => {
        // Reset data for this database
        const items = products.map((p) => ({
            name: p.name,
            amount: faker.number.int({ min: 1, max: 10 }),
        }));

        const transaction: Transaction = {
            items,
            users: accounts,
        };

        await request(app).post("/api/transaction").send(transaction).expect(200);

        const db_accounts = await request(app).get("/api/account/transactions").expect(200);

        const totalCost = transaction.items.reduce((total, { name, amount }) => {
            return total + products.find((p) => p.name === name)!.pricein * amount;
        }, 0);

        for (const u of db_accounts.body) {
            // First find the original price
            const original = accounts.find((x) => x.username === u.username);
            expect(original).toBeDefined();
            expect(u.balance).toBe(original!.balance! - totalCost);
        }
    });

    test("one unknown account doesn't stop the others from being charged", async () => {
        const valid = accounts[0];
        const ghost: Account = { ...valid, id: 999999, username: "ghost" };
        const product = products[0];
        const transaction: Transaction = {
            items: [{ name: product.name, amount: 2 }],
            users: [ghost, valid],
        };

        const response = await request(app).post("/api/transaction").send(transaction).expect(207);
        expect(response.body).toEqual(["Unknown account ghost"]);

        const [row] = await db`SELECT balance FROM account WHERE id = ${valid.id!.toString()}`;
        expect(row.balance).toBe(valid.balance! - product.pricein * 2);
        const rows = await db`SELECT user_id FROM transaction`;
        expect(rows).toHaveLength(1);
        expect(rows[0].user_id).toBe(valid.id);
    });

    test("all accounts unknown returns 400 and writes nothing", async () => {
        const transaction: Transaction = {
            items: [{ name: products[0].name, amount: 1 }],
            users: [
                { ...accounts[0], id: 999998, username: "ghost1" },
                { ...accounts[1], id: 999999, username: "ghost2" },
            ],
        };

        await request(app).post("/api/transaction").send(transaction).expect(400);

        const rows = await db`SELECT user_id FROM transaction`;
        expect(rows).toHaveLength(0);
    });

    test("a failing balance update rolls back that user's transaction rows", async () => {
        const [doomed, valid] = accounts;
        const product = products[0];
        // Balance at the integer minimum, so charging anything makes the UPDATE fail with
        // "integer out of range" after the INSERTs have already run inside the transaction.
        // The pin is cleared so the request reaches the transaction at all.
        const minInt = -2147483648;
        await db`
            UPDATE account
            SET balance = ${minInt}, pincode = NULL
            WHERE id = ${doomed.id!.toString()}
            `;

        const transaction: Transaction = {
            items: [
                { name: product.name, amount: 1 },
                { name: products[1].name, amount: 2 },
            ],
            users: [doomed, valid],
        };

        const response = await request(app).post("/api/transaction").send(transaction).expect(207);
        expect(response.body).toEqual(["Transaction failed for " + doomed.username]);

        // The doomed user's INSERTs were rolled back and the balance is untouched
        const [doomedRow] =
            await db`SELECT balance FROM account WHERE id = ${doomed.id!.toString()}`;
        expect(doomedRow.balance).toBe(minInt);
        const doomedLogs =
            await db`SELECT * FROM transaction WHERE user_id = ${doomed.id!.toString()}`;
        expect(doomedLogs).toHaveLength(0);

        // The other user in the same request was still charged
        const validLogs =
            await db`SELECT * FROM transaction WHERE user_id = ${valid.id!.toString()}`;
        expect(validLogs).toHaveLength(2);
    });

    // Correct pincodes are tested in previous tests
    test("wrong pincode doesn't allow for updating balance", async () => {
        // There is a small bug when it comes to filtering by date
        const pinAccounts = accounts.filter(
            (a) =>
                a.pincode &&
                a.unlocked_until &&
                normalize(a.unlocked_until) < normalize(new Date()),
        );
        const users = pinAccounts.map((a) => ({
            ...a,
            pincode: a.pincode!.split("").reverse().join(""),
        }));
        const transaction: Transaction = {
            items: products.map((p) => ({ name: p.name, amount: 1 })),
            users: users,
        };

        await request(app).post("/api/transaction").send(transaction).expect(400); // Test is bit flunky
        /*for (const account of users) {
            expect(response.text).toContain("Wrong pincode for " + account.username)
        }*/
    });
});
