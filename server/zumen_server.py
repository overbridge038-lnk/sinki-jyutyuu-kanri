# -*- coding: utf-8 -*-
"""図面の保管サーバー（社内用）　ver2026-12-22p
・新規受注状況の画面から届く「暗号化済みの図面」を、社内のフォルダーに預かるだけ。中身は読めない。
・Python 3.8以上の標準機能だけで動く。設定は同じ場所の zumen_server.ini（見本をコピーして作る）。
・ini の合言葉は、最初の起動のときに照合用の文字列（h1:…）へ自動で書きかえる。サーバーに合言葉は残らない。
・起動： python zumen_server.py
"""
import configparser, hashlib, hmac, json, os, re, ssl, sys, threading, time, unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PART_MAX = 1200000
BODY_MAX = 5 * PART_MAX
ID = re.compile(r'[0-9a-f]{18}\Z')
H1 = re.compile(r'h1:[0-9a-f]{64}\Z')  # 合言葉から作った照合用の文字列（画面の token と同じ作り方）
LOCK = threading.Lock()
FAILS = {}  # 合言葉の失敗 {(端末, 種類): [回数, 期限]}


def token(key):
    if H1.match(key):
        return key
    if len(key.strip()) < 8:
        raise SystemExit('合言葉は、閲覧用と更新用で別々の8文字以上にしてください')
    raw = unicodedata.normalize('NFC', key).encode()
    return 'h1:' + hashlib.pbkdf2_hmac('sha256', raw, b'sinki-jyutyuu-kanri/auth/h1', 600000).hex()


def hide_keys(ini, keys):  # ini の合言葉を、照合用の文字列に書きかえる（ほかの行はそのまま）
    with open(ini, encoding='utf-8-sig') as f:
        text = f.read()
    new = text
    for name, value in keys.items():
        new = re.sub(r'(?m)^(%s[ \t]*[=:]).*$' % name, lambda m: m.group(1) + ' ' + value, new)
    if new != text:
        with open(ini + '.tmp', 'w', encoding='utf-8') as f:
            f.write(new)
        os.replace(ini + '.tmp', ini)
        print('ini の合言葉を、照合用の文字列に書きかえました')


class Err(Exception):
    pass


def is_int(x):
    return isinstance(x, int) and not isinstance(x, bool)


class Store:
    def __init__(self, folder, read_key, send_key):
        if not os.path.isdir(folder):
            raise SystemExit('フォルダーが見つかりません（zumen_server.ini の folder）')
        if read_key == send_key:
            raise SystemExit('合言葉は、閲覧用と更新用で別々の8文字以上にしてください')
        self.folder, self.read_key, self.send_key = folder, read_key, send_key

    def path(self, name):
        return os.path.join(self.folder, name)

    def read(self, name):
        try:
            with open(self.path(name), encoding='ascii') as f:
                return f.read()
        except FileNotFoundError:
            raise Err('missing')

    def write(self, name, text):  # 途中で止まっても壊れたファイルを残さない
        tmp = self.path(name + '.tmp')
        with open(tmp, 'w', encoding='ascii') as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path(name))

    def remove(self, name):
        try:
            os.remove(self.path(name))
        except OSError:
            pass

    def ver(self):
        if not os.path.exists(self.path('draws.json')):
            return 0
        return json.loads(self.read('draws.json'))['ver']

    def auth(self, q, who):
        write = q.get('action') in ('part', 'dput')
        if not write and q.get('action') not in ('info', 'dget', 'dchunk'):
            raise Err('input')
        now, slot = time.time(), (who, write)
        n, until = FAILS.get(slot, (0, 0))
        if until < now:
            n = 0
        if n >= 12:
            raise Err('limit')
        key = q.get('key')
        want = self.send_key if write else self.read_key
        if not isinstance(key, str) or not hmac.compare_digest(key.encode(), want.encode()):
            FAILS[slot] = (n + 1, now + 300)
            raise Err('key')

    def handle(self, q, who):
        self.auth(q, who)
        a, ver = q['action'], self.ver()
        if a == 'info':
            return {'dver': ver}
        if a == 'dget':
            return {'dver': ver, 'index': self.read('x_%d.txt' % ver) if ver else None}
        if a == 'dchunk':
            if not ID.match(str(q.get('id'))) or not is_int(q.get('i')):
                raise Err('input')
            return {'data': self.read('d_%s_%d.txt' % (q['id'], q['i']))}
        if a == 'part':
            d = q.get('data')
            if not ID.match(str(q.get('up'))) or not is_int(q.get('i')) or not 0 <= q['i'] <= 80 \
                    or not isinstance(d, str) or len(d) > PART_MAX or not d.isascii():
                raise Err('input')
            self.write('u_%s_%d.txt' % (q['up'], q['i']), d)
            return {}
        return self.dput(q, ver)

    def dput(self, q, ver):
        def bad(a, top):
            return not isinstance(a, list) or len(a) > top or any(
                not isinstance(x, dict) or not ID.match(str(x.get('id'))) or not is_int(x.get('parts'))
                or not 1 <= x['parts'] <= 81 for x in a)
        if q.get('base') != ver:
            raise Err('conflict')
        index = q.get('index')
        if bad(q.get('files'), 20) or bad(q.get('del'), 50) or not isinstance(index, str) \
                or not index or len(index) > PART_MAX or not index.isascii():
            raise Err('input')
        names = ['%s_%d.txt' % (x['id'], i) for x in q['files'] for i in range(x['parts'])]
        if any(not os.path.exists(self.path('u_' + n)) for n in names):
            raise Err('missing')
        for n in names:
            os.replace(self.path('u_' + n), self.path('d_' + n))
        self.write('x_%d.txt' % (ver + 1), index)
        self.write('draws.json', json.dumps({'ver': ver + 1}))  # ここで新しい索引に切り替わる
        for x in q['del']:
            for i in range(x['parts']):
                self.remove('d_%s_%d.txt' % (x['id'], i))
        if ver:
            self.remove('x_%d.txt' % ver)
        for n in os.listdir(self.folder):  # 送信途中で残ったファイルを整理（3時間以上前）
            if re.match(r'u_[0-9a-f]{18}_\d+\.txt', n) and os.path.getmtime(self.path(n)) < time.time() - 10800:
                self.remove(n)
        return {'dver': ver + 1}


def make_handler(store, origins):
    class Handler(BaseHTTPRequestHandler):
        timeout = 60

        def reply(self, code, body=b''):
            self.send_response(code)
            o = self.headers.get('Origin')
            if o in origins:
                self.send_header('Access-Control-Allow-Origin', o)
                self.send_header('Vary', 'Origin')
                self.send_header('Access-Control-Allow-Methods', 'POST')
                self.send_header('Access-Control-Allow-Headers', 'Content-Type')
                self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self.reply(204)

        def do_GET(self):
            self.reply(200, '図面サーバーは動いています'.encode())

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            if self.headers.get('Origin') not in origins or not 0 < n <= BODY_MAX:
                self.close_connection = True
                return self.reply(403)
            try:
                q = json.loads(self.rfile.read(n))
                if not isinstance(q, dict):
                    raise Err('input')
                with LOCK:
                    out = dict(store.handle(q, self.client_address[0]), ok=True)
            except Err as e:
                out = {'ok': False, 'err': str(e)}
            except ValueError:
                out = {'ok': False, 'err': 'input'}
            except OSError as e:
                print('保存エラー：', e, file=sys.stderr)
                out = {'ok': False, 'err': 'create'}
            self.reply(200, json.dumps(out).encode())

        def log_message(self, fmt, *args):
            print(time.strftime('%Y-%m-%d %H:%M:%S'), self.client_address[0], fmt % args)
    return Handler


class Server(ThreadingHTTPServer):
    daemon_threads = True
    ctx = None

    def handle_error(self, request, client_address):
        print(time.strftime('%Y-%m-%d %H:%M:%S'), client_address[0], '通信エラー：', sys.exc_info()[1])

    def finish_request(self, request, client_address):  # TLSの握手は端末ごとに行い、1台の不調で全体を止めない
        if self.ctx:
            request.settimeout(30)
            request = self.ctx.wrap_socket(request, server_side=True)
        super().finish_request(request, client_address)


def main():
    ini = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'zumen_server.ini')
    cp = configparser.ConfigParser(interpolation=None)
    if not cp.read(ini, encoding='utf-8-sig'):
        raise SystemExit('設定ファイルがありません：' + ini)
    c = cp['server']
    keys = {k: token(c[k]) for k in ('read_key', 'send_key')}
    store = Store(c['folder'], keys['read_key'], keys['send_key'])
    hide_keys(ini, keys)
    origins = [x.strip() for x in c['origin'].split(',') if x.strip()]
    srv = Server((c.get('host', '0.0.0.0'), c.getint('port', 8443)), make_handler(store, origins))
    if c.get('cert'):
        srv.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        srv.ctx.load_cert_chain(c['cert'], c.get('cert_key') or None)
    else:
        print('⚠ 証明書（cert）が未設定です。http のままでは、ほかの端末の画面からは使えません')
    print('図面サーバーを開始しました　ポート', srv.server_address[1])
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print('終了しました')


if __name__ == '__main__':
    main()
