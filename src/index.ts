import app from "./app";

const hostname = process.env.HOST?.trim() || "127.0.0.1";
const parsedPort = Number.parseInt(process.env.PORT ?? "", 10);
const port =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535 ? parsedPort : 3000;

export default { fetch: app.fetch, hostname, port };
