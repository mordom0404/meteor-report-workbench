'use strict'
// Repository 门面：server.js 只依赖这一层，不直接接触 SQL。

const { EventsRepo } = require('./events')
const { IdempotencyRepo } = require('./idempotency')
const { SettingsRepo } = require('./settings')
const { TokensRepo } = require('./tokens')
const { RequestLogRepo } = require('./request-log')

function createRepo(db, config) {
  const repo = {
    db: db,
    events: new EventsRepo(db, config),
    idempotency: new IdempotencyRepo(db),
    settings: new SettingsRepo(db),
    tokens: new TokensRepo(db),
    requestLog: new RequestLogRepo(db),
  }
  return repo
}

module.exports = { createRepo }
