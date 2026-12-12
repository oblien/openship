import { createServer } from "node:http";
import Redis from "ioredis";
import postgres from "postgres";

const sql = postgres(process.env.DATABASE_URL, { max: 1 });
const cache = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 });
createServer(async (_request, response) => {
  try {
    const [row] = await sql`SELECT message FROM greeting WHERE id = 1`;
    const requests = await cache.incr("requests");
    response.end(`${process.env.LABEL} ${row.message} ${requests}`);
  } catch (error) {
    console.error(error.message);
    response.writeHead(503).end("waiting for dependencies");
  }
}).listen(3000, "0.0.0.0");
