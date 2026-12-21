/**
 * 新規受注状況　GAS（ver2026-12-21i）
 * ・保存するのは「暗号化された文字列」だけです。客先・品番・単価・写真は画面側で暗号化してから届きます。
 *   GASもGoogleドライブも中身を読めません（復号に必要な合言葉は保存しません）。
 * ・画面は index.html（GitHub Pages と GAS の両方に同じものを置けます）。
 * ・スクリプト プロパティ：FOLDER_ID（専用フォルダID）／READ_KEY（閲覧の合言葉）／SEND_KEY（更新の合言葉）
 *   manifest は自動で作られる版の索引です。編集・削除しないでください。
 */
const KEEP = 12          // 残す版の数
const PART_MAX = 1200000 // 1回で受け取る文字数の上限

function doGet(e) {
  if (e && e.parameter && e.parameter.health === '1') return ContentService.createTextOutput('ok')
  return HtmlService.createHtmlOutputFromFile('index').setTitle('新規受注状況')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
}

function doPost(e) {
  let result
  try { result = orders(JSON.parse(e.postData.contents)) } catch (_) { result = { ok: false, err: 'input' } }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON)
}

// 画面をGASの中で開いたとき（google.script.run）の入口
function ordersText(payload) {
  if (typeof payload !== 'string' || payload.length > PART_MAX + 2000) return '{"ok":false,"err":"input"}'
  try { return JSON.stringify(orders(JSON.parse(payload))) } catch (_) { return '{"ok":false,"err":"server"}' }
}

function orders(q) {
  let lock, stage = 'server'
  try {
    const props = PropertiesService.getScriptProperties(), p = props.getProperties()
    if (!p.FOLDER_ID || !p.READ_KEY || !p.SEND_KEY || p.READ_KEY === p.SEND_KEY ||
      [p.READ_KEY, p.SEND_KEY].some(x => x.trim().length < 8 || /^(change.?me|初期|ここに|設定してください)/i.test(x))) throw 'setup'
    const write = ['part', 'put', 'rollback'].includes(q.action)
    if (!write && !['info', 'get', 'chunk', 'hist'].includes(q.action)) throw 'input'

    lock = LockService.getScriptLock()
    if (!lock.tryLock(12000)) throw 'busy'
    const cache = CacheService.getScriptCache(), failKey = write ? 'fail_write' : 'fail_read'
    const n = Number(cache.get(failKey) || 0)
    if (n >= 12) throw 'limit'
    if (q.key !== (write ? p.SEND_KEY : p.READ_KEY)) { cache.put(failKey, String(n + 1), 300); throw 'key' }

    const history = JSON.parse(props.getProperty('manifest') || '[]')
    const ver = history.length ? history[0].ver : 0
    const meta = ({ ver, time, count, note, parts }) => ({ ver, time, count, note, parts })

    if (q.action === 'hist') return { ok: true, ver, history: history.map(meta) }
    if (q.action === 'info') return { ok: true, ver }

    stage = 'folderId'
    const folder = DriveApp.getFolderById(p.FOLDER_ID.trim())
    stage = 'sharing'
    if (folder.getSharingAccess() !== DriveApp.Access.PRIVATE) throw 'folder'
    stage = 'create'
    const fileOf = name => { const it = folder.getFilesByName(name); return it.hasNext() ? it.next() : null }
    const partName = (v, i) => 'v' + v + '_' + i + '.txt'

    if (q.action === 'get') {
      const v = q.ver === undefined ? ver : q.ver
      if (!v) return { ok: true, ver: 0, parts: 0, count: 0 }
      const item = history.find(x => x.ver === v)
      if (!item) throw 'missing'
      return Object.assign({ ok: true }, meta(item))
    }
    if (q.action === 'chunk') {
      if (!Number.isInteger(q.ver) || !Number.isInteger(q.i)) throw 'input'
      const f = fileOf(partName(q.ver, q.i))
      if (!f) throw 'missing'
      return { ok: true, data: f.getBlob().getDataAsString() }
    }

    if (q.action === 'part') {
      if (!/^[0-9a-f]{18}$/.test(q.up || '') || !Number.isInteger(q.i) || q.i < 0 || q.i > 80 ||
        typeof q.data !== 'string' || q.data.length > PART_MAX) throw 'input'
      const name = 'u_' + q.up + '_' + q.i + '.txt', old = fileOf(name)
      if (old) old.setTrashed(true)
      folder.createFile(name, q.data, MimeType.PLAIN_TEXT)
      return { ok: true }
    }

    // ここから版を増やす操作（put / rollback）。他の人が先に更新していたら conflict
    if (q.base !== ver) throw 'conflict'
    let entry
    if (q.action === 'put') {
      if (!/^[0-9a-f]{18}$/.test(q.up || '') || !Number.isInteger(q.parts) || q.parts < 1 || q.parts > 81) throw 'input'
      const files = []
      for (let i = 0; i < q.parts; i++) { const f = fileOf('u_' + q.up + '_' + i + '.txt'); if (!f) throw 'missing'; files.push(f) }
      files.forEach((f, i) => f.setName(partName(ver + 1, i)))
      entry = { ver: ver + 1, parts: q.parts, count: Math.max(0, Math.min(3000, Number(q.count) || 0)), note: String(q.note || '').slice(0, 80), time: new Date().toISOString() }
    } else { // rollback：古い版のファイルを新しい版としてコピー
      const from = history.find(x => x.ver === q.to)
      if (!from) throw 'missing'
      for (let i = 0; i < from.parts; i++) {
        const f = fileOf(partName(from.ver, i)); if (!f) throw 'missing'
        f.makeCopy(partName(ver + 1, i), folder)
      }
      entry = { ver: ver + 1, parts: from.parts, count: from.count, note: '第' + from.ver + '版を復元', time: new Date().toISOString() }
    }
    stage = 'manifest'
    history.unshift(entry)
    const retired = history.splice(KEEP)
    try { props.setProperty('manifest', JSON.stringify(history)) } catch (e) {
      for (let i = 0; i < entry.parts; i++) { const f = fileOf(partName(entry.ver, i)); if (f) f.setTrashed(true) }
      throw e
    }
    // 古い版と、残ってしまった送信途中のファイルを整理
    let cleanup = false
    for (const item of retired) for (let i = 0; i < item.parts; i++) {
      try { const f = fileOf(partName(item.ver, i)); if (f) f.setTrashed(true) } catch (_) { cleanup = true }
    }
    try {
      const limit = Date.now() - 3 * 3600 * 1000, it = folder.getFiles()
      while (it.hasNext()) { const f = it.next(); if (f.getName().indexOf('u_') === 0 && f.getDateCreated().getTime() < limit) f.setTrashed(true) }
    } catch (_) { cleanup = true }
    return { ok: true, ver: entry.ver, cleanup }
  } catch (e) {
    return { ok: false, err: typeof e === 'string' ? e : e === 0 ? 'input' : stage }
  } finally {
    if (lock && lock.hasLock()) lock.releaseLock()
  }
}
