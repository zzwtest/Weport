#!/usr/bin/env node
/**
 * Thin wrapper around Weport's CLI command surface.
 *
 * It intentionally does not talk to WCDB directly: every operation still goes
 * through the same compiled `packages/weport-tui` client and headless engine.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cli = join(root, 'packages', 'weport-tui', 'bin', 'weport.mjs')
const exe = join(root, 'release', 'win-unpacked', 'Weport.exe')

function usage() {
  process.stdout.write(`微信聊天 CLI

用法
  wechat-cli sessions [--search 名字] [--page 1] [--size 20] [--json]
  wechat-cli recent --session <会话ID> [--count 20] [--json]
  wechat-cli moments [--user 名字或wxid] [--search 内容] [--page 1] [--size 20]
                     [--since 2026-01-01] [--to 2026-01-31] [--json]
  wechat-cli moments-authors [--search 名字] [--json]
  wechat-cli export --session <会话ID> --output <导出根目录>
                    [--mode incremental|overwrite|rename]
                    [--since 2026-01-01] [--to 2026-01-31]
                    [--sender <群成员wxid>] [--media | --images] [--json]
  wechat-cli moments-export --output <导出目录>
                    [--user 名字或wxid] [--search 内容]
                    [--since 2026-01-01] [--to 2026-01-31]
                    [--format json|html|markdown|arkmejson]
                    [--media | --images] [--videos] [--live-photos] [--json]
  wechat-cli ping

说明
  --mode incremental  时间增量导出；无 --since 时使用导出目录里的检查点，
                      首次没有检查点则做一次全量并建立检查点。
  --mode overwrite    全量导出并覆盖同名旧产物。
  --mode rename       全量导出；同名旧产物保留，新产物自动改名。

示例
  wechat-cli sessions --search 啾啾
  wechat-cli sessions --page 2 --size 50 --json
  wechat-cli recent --session wxid_xxx --count 20
  wechat-cli recent --session 123@chatroom --count 50 --json
  wechat-cli moments-authors --search 啾啾
  wechat-cli moments --user 啾啾 --page 1 --size 20
  wechat-cli moments --user wxid_xxx --since 2026-01-01 --to 2026-01-31 --json
  wechat-cli export --session wxid_xxx --output D:\\wechat-export --mode overwrite
  wechat-cli export --session 123@chatroom --output D:\\wechat-export --mode incremental
  wechat-cli moments-export --user 啾啾 --output D:\\朋友圈导出 --images
  wechat-cli moments-export --output D:\\朋友圈导出 --since 2026-01-01 --to 2026-01-31 --media
`)
}

function parseOptions(argv) {
  const options = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      options._.push(token)
      continue
    }
    const key = token.slice(2)
    const inline = key.includes('=')
      ? key.slice(key.indexOf('=') + 1)
      : undefined
    const name = inline === undefined ? key : key.slice(0, key.indexOf('='))
    let value = inline
    if (value === undefined) {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        index += 1
      } else {
        value = true
      }
    }
    options[name] = value
  }
  if (options['live-photos'] !== undefined) {
    options.livePhotos = options['live-photos']
  }
  return options
}

function runCli(command, args = [], engineExe) {
  const argv = [cli, command, ...args, '--exe', engineExe, '--json']
  const result = spawnSync(process.execPath, argv, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20 * 60 * 1000,
  })
  if (result.error) throw result.error
  const stdout = String(result.stdout || '').trim()
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`CLI 输出不是 JSON：${stdout || result.stderr || '(no output)'}`)
  }
  if (!parsed.success) {
    const error = new Error(parsed.error || `${command} 执行失败`)
    error.result = parsed
    throw error
  }
  return parsed
}

function timestamp(seconds) {
  if (!seconds) return ''
  return new Date(Number(seconds) * 1000).toLocaleString('zh-CN', { hour12: false })
}

function booleanArg(name, value) {
  if (value === undefined) return null
  const enabled = value === true || String(value).toLowerCase() === 'true'
  return `${name}=${enabled ? 'true' : 'false'}`
}

async function recentMessages(options, engineExe) {
  const sessionId = String(options.session ?? '').trim()
  if (!sessionId) throw new Error('缺少 --session <会话ID>')
  const requested = Math.max(1, Math.min(2000, Number(options.count ?? options.limit ?? 20) || 20))
  const result = runCli('messages.list', [
    `session=${sessionId}`,
    `limit=${requested}`,
  ], engineExe)
  const messages = (Array.isArray(result.data) ? result.data : [])
    .slice()
    .sort((left, right) => Number(left.at || 0) - Number(right.at || 0))
    .slice(-requested)

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      success: true,
      session: sessionId,
      requested,
      returned: messages.length,
      messages,
    }, null, 2)}\n`)
    return
  }

  process.stdout.write(`会话：${sessionId}\n最近 ${messages.length}/${requested} 条（按时间正序）\n\n`)
  for (const message of messages) {
    const role = message.from === 'me' ? '我' : (message.sender || '对方')
    const time = timestamp(message.at)
    const text = String(message.text || '').replace(/\s*\n\s*/g, ' ')
    process.stdout.write(`[${time}] ${role}: ${text}\n`)
  }
}

function normalizeMoment(post, index) {
  return {
    id: String(post.id || post.tid || index),
    author: post.nickname || post.author || post.authorName || post.username || '未知',
    username: post.username || '',
    at: Number(post.createTime || post.timestamp || 0),
    content: String(post.contentDesc || post.content || ''),
    type: post.type,
    media: Array.isArray(post.media) ? post.media : [],
    likes: Array.isArray(post.likes) ? post.likes : [],
    comments: Array.isArray(post.comments) ? post.comments : [],
    location: post.location || null,
    linkTitle: post.linkTitle || null,
    linkUrl: post.linkUrl || null,
  }
}

function collectTimelinePages(engineExe, { batchSize = 200, stopAt, user } = {}) {
  const posts = []
  for (let offset = 0; ; offset += batchSize) {
    const args = [`limit=${batchSize}`, `offset=${offset}`]
    if (user) args.push(`user=${user}`)
    if (stopAt !== undefined && posts.length + batchSize > stopAt) {
      args[0] = `limit=${stopAt - posts.length}`
    }
    const result = runCli('sns.timeline', args, engineExe)
    const rows = Array.isArray(result.data) ? result.data : []
    posts.push(...rows.map(normalizeMoment))
    if (rows.length < batchSize) break
    if (stopAt !== undefined && posts.length >= stopAt) break
  }
  return posts
}

async function listMoments(options, engineExe) {
  const search = String(options.search ?? options.q ?? '').trim().toLowerCase()
  const user = String(options.user ?? options.author ?? '').trim()
  const size = Math.max(1, Math.min(200, Number(options.size ?? options.limit ?? 20) || 20))
  const page = Math.max(1, Number(options.page ?? 1) || 1)
  const resolvedUser = user
    ? await resolveMomentUser(user, engineExe)
    : null
  const posts = collectTimelinePages(engineExe, {
    stopAt: resolvedUser ? undefined : page * size,
    user: resolvedUser?.id,
  })
  const filtered = posts.filter((post) => {
    if (resolvedUser && post.username !== resolvedUser.id) return false
    if (search && !`${post.content} ${post.author} ${post.username}`.toLowerCase().includes(search)) return false
    return true
  })
  filtered.sort((left, right) => Number(right.at || 0) - Number(left.at || 0))
  const total = filtered.length
  const pages = Math.max(1, Math.ceil(total / size))
  const start = (page - 1) * size
  const items = filtered.slice(start, start + size)

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      success: true,
      user: resolvedUser || (user || null),
      page,
      size,
      total,
      pages,
      items,
    }, null, 2)}\n`)
    return
  }
  process.stdout.write(`朋友圈 ${resolvedUser ? `· ${resolvedUser.name}` : ''}：共 ${total} 条，第 ${page}/${pages} 页\n`)
  for (const post of items) {
    const body = post.content.replace(/\s*\n\s*/g, ' ')
    const meta = [`♥ ${post.likes.length}`, `💬 ${post.comments.length}`, `📷 ${post.media.length}`].join(' ')
    process.stdout.write(`[${timestamp(post.at)}] ${post.author}: ${body || '(无文字)'}  ${meta}\n`)
  }
}

async function listMomentAuthors(options, engineExe) {
  const args = []
  const search = String(options.search ?? options.q ?? '').trim()
  if (search) args.push(`keyword=${search}`)
  const result = runCli('sns.authors', args, engineExe)
  const rows = Array.isArray(result.data) ? result.data : []
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ success: true, total: rows.length, items: rows }, null, 2)}\n`)
    return
  }
  process.stdout.write(`共 ${rows.length} 个朋友圈联系人\n`)
  for (const row of rows) {
    process.stdout.write(`${String(row.id).padEnd(28)} ${row.name || row.id}\n`)
  }
}

async function resolveMomentUser(value, engineExe) {
  const needle = value.trim().toLowerCase()
  const result = runCli('sns.authors', [], engineExe)
  const rows = Array.isArray(result.data) ? result.data : []
  const exact = rows.find(row => row.id === value || String(row.name || '').toLowerCase() === needle)
  if (exact) return exact
  const matches = rows.filter(row => `${row.name || ''} ${row.id || ''}`.toLowerCase().includes(needle))
  if (matches.length === 1) return matches[0]
  if (matches.length === 0) throw new Error(`找不到朋友圈用户：${value}`)
  throw new Error(`用户名不唯一：${value}。请改用完整 wxid；候选：\n${matches.slice(0, 20).map(row => `${row.id}  ${row.name}`).join('\n')}`)
}

async function listSessions(options, engineExe) {
  const search = String(options.search ?? options.q ?? '').trim().toLowerCase()
  const size = Math.max(1, Math.min(500, Number(options.size ?? options.limit ?? 20) || 20))
  const page = Math.max(1, Number(options.page ?? 1) || 1)
  const result = runCli('sessions.list', ['limit=2000'], engineExe)
  const all = Array.isArray(result.data) ? result.data : []
  const filtered = search
    ? all.filter(row => `${row.name || ''} ${row.id || ''}`.toLowerCase().includes(search))
    : all
  const total = filtered.length
  const pages = Math.max(1, Math.ceil(total / size))
  const start = (page - 1) * size
  const items = filtered.slice(start, start + size)

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ success: true, page, size, total, pages, items }, null, 2)}\n`)
    return
  }
  process.stdout.write(`共 ${total} 个会话，第 ${page}/${pages} 页\n`)
  for (const row of items) {
    process.stdout.write(`${String(row.id).padEnd(28)} ${String(row.type).padEnd(8)} ${String(row.messageCount ?? 0).padStart(6)}  ${timestamp(row.lastAt)}  ${row.name || row.id}\n`)
  }
}

function statePath(output) {
  return join(output, '.wechat-cli-incremental.json')
}

function readCheckpoint(output, sessionId) {
  const file = statePath(output)
  if (!existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`增量检查点损坏：${file}（${error.message}）`)
  }
}

function writeCheckpoint(output, sessionId, data) {
  mkdirSync(output, { recursive: true })
  const file = statePath(output)
  const state = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : {}
  state[sessionId] = { ...state[sessionId], ...data, updatedAt: Date.now() }
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function exportMessages(options, engineExe) {
  const sessionId = String(options.session ?? '').trim()
  const output = String(options.output ?? '').trim()
  if (!sessionId) throw new Error('缺少 --session <会话ID>')
  if (!output) throw new Error('缺少 --output <导出根目录>')

  const mode = String(options.mode ?? 'incremental').toLowerCase()
  if (!['incremental', 'overwrite', 'rename'].includes(mode)) {
    throw new Error('--mode 只支持 incremental | overwrite | rename')
  }

  const args = [`session=${sessionId}`, `output=${output}`]
  let explicitRange = false
  if (options.since !== undefined && options.since !== true) {
    args.push(`from=${options.since}`)
    explicitRange = true
  }
  if (options.to !== undefined && options.to !== true) {
    args.push(`to=${options.to}`)
    explicitRange = true
  }

  let checkpoint
  if (mode === 'incremental' && !explicitRange) {
    checkpoint = readCheckpoint(output, sessionId)
    const lastAt = Number(checkpoint.lastAt || 0)
    if (lastAt > 0) {
      args.push(`from=${lastAt + 1}`)
    }
  }

  if (mode !== 'incremental') {
    args.push(`strategy=${mode}`)
  } else {
    // Incremental chunks are immutable; overwrite the current chunk if rerun.
    args.push('strategy=overwrite')
  }

  if (options.sender !== undefined && options.sender !== true) {
    args.push(`sender=${options.sender}`)
  }

  for (const [option, name] of [
    ['media', 'media'],
    ['images', 'images'],
    ['voices', 'voices'],
    ['videos', 'videos'],
    ['emojis', 'emojis'],
    ['files', 'files'],
    ['avatars', 'avatars'],
  ]) {
    const arg = booleanArg(name, options[option])
    if (arg) args.push(arg)
  }

  const result = runCli('messages.export', args, engineExe)
  const data = result.data || {}

  if (mode === 'incremental' && !explicitRange && !data.empty) {
    const sessions = runCli('sessions.list', ['limit=2000'], engineExe).data || []
    const current = sessions.find(row => row.id === sessionId)
    const lastAt = Number(current?.lastAt || 0)
    if (lastAt > 0) {
      writeCheckpoint(output, sessionId, { lastAt })
    }
  }

  process.stdout.write(`${JSON.stringify({
    success: true,
    mode,
    ...data,
  }, null, 2)}\n`)
}

async function exportMoments(options, engineExe) {
  const output = String(options.output ?? '').trim()
  if (!output) throw new Error('缺少 --output <导出目录>')
  const userValue = String(options.user ?? options.author ?? '').trim()
  const resolvedUser = userValue ? await resolveMomentUser(userValue, engineExe) : null

  const args = [`output=${output}`]
  if (resolvedUser) args.push(`user=${resolvedUser.id}`)
  const search = String(options.search ?? options.q ?? '').trim()
  if (search) args.push(`keyword=${search}`)
  if (options.since !== undefined && options.since !== true) args.push(`from=${options.since}`)
  if (options.to !== undefined && options.to !== true) args.push(`to=${options.to}`)
  const format = String(options.format ?? 'json').toLowerCase()
  if (format !== 'json') args.push(`format=${format}`)

  for (const [option, name] of [
    ['media', 'images'],
    ['media', 'videos'],
    ['media', 'livePhotos'],
    ['images', 'images'],
    ['videos', 'videos'],
    ['livePhotos', 'livePhotos'],
  ]) {
    const arg = booleanArg(name, options[option])
    if (arg) args.push(arg)
  }

  const result = runCli('sns.export', args, engineExe)
  process.stdout.write(`${JSON.stringify({
    ...result,
    user: resolvedUser || (userValue || null),
  }, null, 2)}\n`)
}

async function main() {
  const options = parseOptions(process.argv.slice(2))
  const command = options._[0]
  if (options.help || command === 'help' || !command) {
    usage()
    return command ? 0 : 2
  }

  const engineExe = String(options.exe ?? process.env.WEPORT_ENGINE ?? exe)
  if (!existsSync(engineExe)) {
    throw new Error(`找不到 Weport 引擎：${engineExe}（可用 --exe 指定）`)
  }

  if (command === 'ping') {
    const result = runCli('cli.ping', [], engineExe)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }
  if (command === 'sessions') {
    await listSessions(options, engineExe)
    return 0
  }
  if (command === 'recent') {
    await recentMessages(options, engineExe)
    return 0
  }
  if (command === 'moments') {
    await listMoments(options, engineExe)
    return 0
  }
  if (command === 'moments-authors') {
    await listMomentAuthors(options, engineExe)
    return 0
  }
  if (command === 'moments-export') {
    await exportMoments(options, engineExe)
    return 0
  }
  if (command === 'export') {
    await exportMessages(options, engineExe)
    return 0
  }
  usage()
  return 3
}

main().then((code) => {
  process.exit(code)
}).catch((error) => {
  process.stderr.write(`${String(error?.stack || error)}\n`)
  process.exit(1)
})
