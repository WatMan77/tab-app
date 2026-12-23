import { describe, test, expect, afterAll, beforeEach, beforeAll } from "bun:test";
import request from "supertest";
import app from "../index";
import { clearDatabase, db, initDb } from "../src/database";
import { admin, createRandomAccount, products } from "./db_values";
import { type Account } from "@app/common";
import { commonFieldMap, redisClient, toNewAccount } from "../src/utils";
import { faker } from "@faker-js/faker";

const accountAmount = 40;
let accounts: Account[] = [];

beforeAll(() => {
    faker.seed(479407);
    accounts = [
        ...new Map(
            Array.from({ length: accountAmount }, () => createRandomAccount()).map((acc) => [
                acc.username,
                acc,
            ]),
        ).values(),
    ];
});

beforeEach(async () => {
    await redisClient.flushAll();
    await initDb();
    await clearDatabase();

    for (const acc of accounts) {
        await db`INSERT INTO account ${db(acc)}`;
    }

    await db`INSERT INTO product ${db(products)}`;

    // Add the admin to the database
    const hash = await Bun.password.hash(admin.password);
    await db`
    INSERT INTO admin (username, hash)
    VALUES (${admin.username}, ${hash})
    `;
});

afterAll(() => {
    console.log("Ending it");
    // db.end()
});

describe("Accounts", () => {
    test("get all users", async () => {
        const response = await request(app).get("/api/account/transactions");
        const body = response.body as unknown[];
        expect(body).toBeArray();
        // The route is open, so it must never hand out the password hashes
        body.forEach((a) => expect(a).not.toHaveProperty("pincode"));

        const accs: Account[] = body.map((a) => toNewAccount(a));

        // Ensure every account in "accounts" list exists in the response
        accs.forEach((a) => {
            const found = accounts.find((x) => x.username == a.username);
            expect(found).toBeDefined();

            const expected = { ...found! };
            delete expected.pincode;
            const commonFielded = commonFieldMap(expected, a);
            expect(commonFielded).toEqual(expected);
        });
    });

    test("add a new account", async () => {
        const login = await request(app)
            .post("/api/login")
            .send({ ...admin });
        const token = login.body.token;

        const newAccounts = Array.from({ length: accountAmount }, () => createRandomAccount());

        for (const newAccount of newAccounts) {
            await request(app)
                .post("/api/account")
                .set("Authorization", `Bearer ${token}`)
                .send(newAccount)
                .expect(201);
        }
    });

    test("new accounts are present in the database", async () => {
        const login = await request(app)
            .post("/api/login")
            .send({ ...admin });
        const token = login.body.token;
        const newAccounts = Array.from({ length: accountAmount }, () => createRandomAccount());

        for (const newAccount of newAccounts) {
            await request(app)
                .post("/api/account")
                .set("Authorization", `Bearer ${token}`)
                .send(newAccount)
                .expect(201);
        }

        const response = await request(app).get("/api/account/transactions");
        const body: unknown[] = response.body as unknown[];
        expect(body).toBeArray();
        const accs: Account[] = body.map((a) => toNewAccount(a));
        expect(accs).toHaveLength(accounts.length + newAccounts.length);

        // Ensure every account in "accounts" list exists in the response
        // New ones
        for (const a of newAccounts) {
            const found = accs.find((x) => x.username === a.username);
            expect(found).toBeDefined();

            const commonFielded = commonFieldMap(a, found);
            delete a?.pincode;
            delete commonFielded.pincode;
            expect(commonFielded).toEqual(a);
        }

        // Old ones
        for (const a of accounts) {
            const found = accs.find((x) => x.username == a.username);
            expect(found).toBeDefined();
            const commonFielded = commonFieldMap(a, found);
            delete a?.pincode;
            delete commonFielded.pincode;
            expect(commonFielded).toEqual(a);
        }
    });

    test("adding same named user should faile", async () => {
        const login = await request(app)
            .post("/api/login")
            .send({ ...admin });
        const token = login.body.validateToken;
        const newAccounts = Array.from({ length: accountAmount }, () => createRandomAccount());
        for (const newAccount of newAccounts) {
            await request(app)
                .post("/api/account")
                .set("Authorization", `Bearer ${token}`)
                .send(newAccount)
                .expect(201);
        }
        for (const newAccount of newAccounts) {
            const response = await request(app)
                .post("/api/account")
                .set("Authorization", `Bearer ${token}`)
                .send(newAccount)
                .expect(400);
            expect(response.body.detail).toBe(
                `Key (username)=(${newAccount.username}) already exists.`,
            );
        }
    });
});
describe("close tabs with balance <= 0", () => {
    const login = async (): Promise<string> => {
        const response = await request(app)
            .post("/api/login")
            .send({ ...admin });
        return response.body.token;
    };

    // Random balances are rarely <= 0, so give a few accounts known ones
    const setUpBalances = async () => {
        const [a, b, c, d] = accounts;
        await db`UPDATE account SET balance = -500, closed = false WHERE username = ${a!.username}`;
        await db`UPDATE account SET balance = 0, closed = false WHERE username = ${b!.username}`;
        await db`UPDATE account SET balance = -100, closed = true WHERE username = ${c!.username}`;
        await db`UPDATE account SET balance = 500, closed = false WHERE username = ${d!.username}`;
    };

    test("needs a valid token", async () => {
        // validateToken answers 400 when the token is missing and 401 when it is invalid
        await request(app).post("/api/account/closed/empty").expect(400);
        await request(app)
            .post("/api/account/closed/empty")
            .set("Authorization", "Bearer not-a-token")
            .expect(401);
    });

    test("closes every open account with balance <= 0 and nothing else", async () => {
        await setUpBalances();
        const before: { username: string; balance: number; closed: boolean }[] =
            await db`SELECT username, balance, closed FROM account`;
        const expectedClosed = before.filter((a) => a.balance <= 0 && !a.closed).length;
        expect(expectedClosed).toBeGreaterThanOrEqual(2);

        const token = await login();
        const response = await request(app)
            .post("/api/account/closed/empty")
            .set("Authorization", `Bearer ${token}`)
            .expect(200);
        expect(response.body.closed).toBe(expectedClosed);
        expect(response.body.message).toBe(`Closed ${expectedClosed} tabs`);

        const after: { username: string; balance: number; closed: boolean }[] =
            await db`SELECT username, balance, closed FROM account`;
        for (const acc of after) {
            const old = before.find((a) => a.username === acc.username)!;
            // Empty accounts are closed, the rest keep the status they had
            expect(acc.closed).toBe(acc.balance <= 0 ? true : old.closed);
        }
    });

    test("clears the cached account list", async () => {
        await setUpBalances();
        // Fill the cache, so a stale entry would be served afterwards
        await request(app).get("/api/account").expect(200);

        const token = await login();
        await request(app)
            .post("/api/account/closed/empty")
            .set("Authorization", `Bearer ${token}`)
            .expect(200);

        const response = await request(app).get("/api/account").expect(200);
        const a = (response.body as Account[]).find((x) => x.username === accounts[0]!.username);
        expect(a?.closed).toBe(true);
    });

    test("a second call closes nothing", async () => {
        await setUpBalances();
        const token = await login();
        await request(app)
            .post("/api/account/closed/empty")
            .set("Authorization", `Bearer ${token}`)
            .expect(200);
        const response = await request(app)
            .post("/api/account/closed/empty")
            .set("Authorization", `Bearer ${token}`)
            .expect(200);
        expect(response.body).toEqual({ closed: 0, message: "Closed 0 tabs" });
    });
});
