import { db } from "./database";
import { cleanRedisAccounts } from "./utils";
import { io } from "..";

// Closes every open account with balance <= 0, clears the account cache and tells clients.
// Used by the daily cron job and by the admin "Close tabs" button (POST /api/account/closed/empty).
// Returns how many accounts were closed.
const closeEmptyAccounts = async (): Promise<number> => {
    const rows: { id: number }[] = await db`
        UPDATE account
        SET closed = true
        WHERE balance <= 0 AND closed = false
        RETURNING id
        `;
    // GET /api/account is cached for 600 s, so clients would otherwise refetch stale accounts
    await cleanRedisAccounts();
    io.emit("accounts-updated");
    return rows.length;
};

const checkBalanceCron = async () => {
    try {
        await closeEmptyAccounts();
    } catch (e) {
        console.log("Error in balance cron job\n", e);
    }
};

Bun.cron("0 12 * * *", checkBalanceCron);

export { closeEmptyAccounts };
