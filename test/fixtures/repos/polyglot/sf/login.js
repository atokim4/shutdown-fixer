const jsforce = require("jsforce");

async function connect() {
  const conn = new jsforce.Connection({
    oauth2: { clientId: process.env.SF_CLIENT_ID, clientSecret: process.env.SF_CLIENT_SECRET, loginUrl: "https://login.salesforce.com" },
  });
  await conn.login(process.env.SF_USER, process.env.SF_PASS + process.env.SF_TOKEN);
  return conn;
}

module.exports = { connect };
