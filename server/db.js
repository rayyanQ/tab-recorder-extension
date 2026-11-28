const { Pool } = require("pg");

let pool;

function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

async function checkDatabase() {
  await getPool().query("SELECT 1");
}

async function waitForDatabase() {
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await checkDatabase();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw lastError || new Error("Postgres did not become ready.");
}

module.exports = { getPool, checkDatabase, waitForDatabase };
