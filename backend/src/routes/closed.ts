import express from "express";
import { db } from "../database";
import { cleanRedisAccounts, toNewAccount } from "../utils";
import { validateToken } from "../middlewares";
import { closeEmptyAccounts } from "../cron-jobs";

const router = express.Router();

router.put("/", validateToken, async (req, res) => {
    const account = req.body;
    try {
        const confirmedAccount = toNewAccount(account);
        const status: string = (!confirmedAccount.closed).toString();
        await db`
        UPDATE account
        SET closed = ${status}
        WHERE username = ${confirmedAccount.username}
        `;
        await cleanRedisAccounts();
        res.status(201).send("OK");
    } catch (e) {
        res.status(401).send("Changing piikki status failed: " + e);
    }
});

// Closes every open account with balance <= 0, like the daily cron job.
router.post("/empty", validateToken, async (_req, res) => {
    try {
        const closed = await closeEmptyAccounts();
        res.status(200).json({
            closed,
            message: `Closed ${closed} ${closed === 1 ? "tab" : "tabs"}`,
        });
    } catch (e) {
        console.log(e);
        res.status(500).json({ error: "Closing tabs failed" });
    }
});

export { router as closeRouter };
