/**
 * 新規受注状況　GAS（ver2026-12-22p）
 * ・保存するのは「暗号化された文字列」だけです。客先・品番・単価・写真は画面側で暗号化してから届きます。
 *   READ_KEY と SEND_KEY は、画面の設定「合言葉をGASから消す」を押すと、照合用の文字列（h1:…）に置きかわります。
 *   そのあとは、このGoogleアカウントに入られても、合言葉が分からない限り中身は読めません。
 * ・画面は index.html（GitHub Pages と GAS の両方に同じものを置けます）。
 * ・スクリプト プロパティ：FOLDER_ID（専用フォルダID）／READ_KEY（閲覧の合言葉）／SEND_KEY（更新の合言葉）
 *   manifest（受注の版の索引）と draws（図面の索引）は自動で作られます。編集・削除しないでください。
 *   drawstore（図面の保管先。暗号文）は画面の設定から変更します。
 * ・図面も暗号化した文字列だけを、FOLDER_ID の中に自動で作る「図面」フォルダへ保存します。
 */
const KEEP = 12          // 残す版の数
const PART_MAX = 1200000 // 1回で受け取る文字数の上限
const H1 = /^h1:[0-9a-f]{64}$/ // 合言葉から作った照合用の文字列の形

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
    // 合言葉の持ち方：h1＝照合用の文字列だけ（合言葉そのものは置かない）、plain＝合言葉がそのまま入っている
    const h1 = [p.READ_KEY, p.SEND_KEY].every(x => H1.test(x))
    if (q.action === 'mode') return { ok: true, auth: h1 ? 'h1' : 'plain' }
    const write = ['part', 'put', 'rollback', 'dput', 'dset', 'rekey'].includes(q.action)
    if (!write && !['info', 'get', 'chunk', 'hist', 'dget', 'dchunk'].includes(q.action)) throw 'input'

    if (h1 !== H1.test(q.key)) throw h1 ? 'version' : 'plainkey' // 古い画面／設定が古い形に戻っている

    lock = LockService.getScriptLock()
    if (!lock.tryLock(12000)) throw 'busy'
    const cache = CacheService.getScriptCache(), failKey = write ? 'fail_write' : 'fail_read'
    const n = Number(cache.get(failKey) || 0)
    if (n >= 12) throw 'limit'
    if (q.key !== (write ? p.SEND_KEY : p.READ_KEY)) { cache.put(failKey, String(n + 1), 300); throw 'key' }

    if (q.action === 'rekey') { // 合言葉そのものを、画面で作った照合用の文字列に置きかえる
      if (q.oldRead !== p.READ_KEY || !H1.test(q.read) || !H1.test(q.send) || q.read === q.send) throw 'input'
      props.setProperties({ READ_KEY: q.read, SEND_KEY: q.send })
      return { ok: true }
    }

    const history = JSON.parse(props.getProperty('manifest') || '[]')
    const ver = history.length ? history[0].ver : 0
    const meta = ({ ver, time, count, note, parts }) => ({ ver, time, count, note, parts })

    if (q.action === 'hist') return { ok: true, ver, history: history.map(meta) }
    const dinfo = JSON.parse(props.getProperty('draws') || '{"ver":0}') // 図面の索引 {ver, n, folder, time}
    const dset = props.getProperty('drawstore') || ''
    if (q.action === 'info') return { ok: true, ver, dver: dinfo.ver, dset }
    if (q.action === 'dset') { // 図面の保管先を変える（値は画面側で暗号化した文字列。空ならこのドライブ）
      if (typeof q.value !== 'string' || q.value.length > 4000 || typeof q.base !== 'string') throw 'input'
      if (q.base !== dset) throw 'conflict'
      props.setProperty('drawstore', q.value)
      return { ok: true }
    }

    stage = 'folderId'
    const folder = DriveApp.getFolderById(p.FOLDER_ID.trim())
    stage = 'sharing'
    if (folder.getSharingAccess() !== DriveApp.Access.PRIVATE) throw 'folder'
    stage = 'create'
    const fileOf = name => { const it = folder.getFilesByName(name); return it.hasNext() ? it.next() : null }
    const partName = (v, i) => 'v' + v + '_' + i + '.txt'
    const ID = /^[0-9a-f]{18}$/

    /* ---------- 図面 ---------- */
    if (q.action === 'dget' || q.action === 'dchunk' || q.action === 'dput' || (q.action === 'part' && q.draw === true)) {
      stage = 'folderId'
      let df = null
      if (dinfo.folder) df = DriveApp.getFolderById(dinfo.folder)
      else { const it = folder.getFoldersByName('図面'); if (it.hasNext()) df = it.next() }
      if (!df && q.action === 'part') df = folder.createFolder('図面')
      stage = 'sharing'
      if (df && df.getSharingAccess() !== DriveApp.Access.PRIVATE) throw 'folder'
      stage = 'create'
      const dfile = name => { const it = df && df.getFilesByName(name); return it && it.hasNext() ? it.next() : null }

      if (q.action === 'dget') {
        if (!dinfo.ver) return { ok: true, dver: 0, index: null }
        const f = dfile('x_' + dinfo.ver + '.txt'); if (!f) throw 'missing'
        return { ok: true, dver: dinfo.ver, index: f.getBlob().getDataAsString() }
      }
      if (q.action === 'dchunk') {
        if (!ID.test(q.id || '') || !Number.isInteger(q.i)) throw 'input'
        const f = dfile('d_' + q.id + '_' + q.i + '.txt'); if (!f) throw 'missing'
        return { ok: true, data: f.getBlob().getDataAsString() }
      }
      if (q.action === 'part') {
        if (!ID.test(q.up || '') || !Number.isInteger(q.i) || q.i < 0 || q.i > 80 || typeof q.data !== 'string' || q.data.length > PART_MAX) throw 'input'
        const name = 'u_' + q.up + '_' + q.i + '.txt', old = dfile(name)
        if (old) old.setTrashed(true)
        df.createFile(name, q.data, MimeType.PLAIN_TEXT)
        return { ok: true }
      }
      // dput：図面の本体を確定し、索引を入れ替える。他の人が先に更新していたら conflict
      if (q.base !== dinfo.ver) throw 'conflict'
      const okList = (a, max) => Array.isArray(a) && a.length <= max && a.every(x => x && ID.test(x.id || '') && Number.isInteger(x.parts) && x.parts > 0 && x.parts <= 81)
      if (!df || !okList(q.files, 20) || !okList(q.del, 50) || typeof q.index !== 'string' || !q.index || q.index.length > PART_MAX) throw 'input'
      const found = []
      for (const x of q.files) for (let i = 0; i < x.parts; i++) {
        const f = dfile('u_' + x.id + '_' + i + '.txt'); if (!f) throw 'missing'
        found.push([f, 'd_' + x.id + '_' + i + '.txt'])
      }
      const next = dinfo.ver + 1
      let made = null
      try {
        found.forEach(([f, name]) => f.setName(name))
        made = df.createFile('x_' + next + '.txt', q.index, MimeType.PLAIN_TEXT)
        stage = 'manifest'
        props.setProperty('draws', JSON.stringify({ ver: next, n: Math.max(0, Number(q.n) || 0), folder: df.getId(), time: new Date().toISOString() }))
      } catch (e) {
        found.forEach(([f]) => { try { f.setTrashed(true) } catch (_) { } })
        if (made) made.setTrashed(true)
        throw e
      }
      // 差し替え・削除した図面と、古い索引、送信途中で残ったファイルを整理
      let cleanup = false
      const trash = name => { try { const f = dfile(name); if (f) f.setTrashed(true) } catch (_) { cleanup = true } }
      for (const x of q.del) for (let i = 0; i < x.parts; i++) trash('d_' + x.id + '_' + i + '.txt')
      if (dinfo.ver) trash('x_' + dinfo.ver + '.txt')
      try {
        const limit = Date.now() - 3 * 3600 * 1000, it = df.searchFiles("title contains 'u_'")
        while (it.hasNext()) { const f = it.next(); if (f.getName().indexOf('u_') === 0 && f.getDateCreated().getTime() < limit) f.setTrashed(true) }
      } catch (_) { cleanup = true }
      return { ok: true, dver: next, cleanup }
    }

    if (q.action === 'get') {
      const v = q.ver === undefined ? ver : q.ver
      if (!v) return { ok: true, ver: 0, parts: 0, count: 0, dset }
      const item = history.find(x => x.ver === v)
      if (!item) throw 'missing'
      return Object.assign({ ok: true, dset }, meta(item))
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
