"""Serve only the designated device, via pinned TLS, during one enrollment."""
import base64, hashlib, http.server, json, os, shutil, ssl, time, zipfile
from pathlib import Path
from cryptography import x509
from cryptography.hazmat.primitives import serialization as ser

base=Path.home()/'.local/share/qiu-test'
repo=Path(__file__).resolve().parents[1]
cfg=json.loads((base/'config.json').read_text())
payload=base/'payload'
python='4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3'
node='63c259c81e5d472b5f11c8d506070130cb04a1ecf84b80377a34ed6ec9048088'
for path,digest in [(base/'python.zip',python),(payload/'node.exe',node)]:
    if hashlib.sha256(path.read_bytes()).hexdigest()!=digest: raise RuntimeError('Invalid runtime')
os.umask(0o077)
bundle=base/'worker.zip'
with zipfile.ZipFile(bundle,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=2) as out:
    with zipfile.ZipFile(base/'python.zip') as z:
        for name in z.namelist():
            if name != 'python312._pth': out.writestr(name,z.read(name))
    out.writestr('python312._pth','python312.zip\n.\nLib/site-packages\nimport site\n')
    for item in payload.rglob('*'):
        if item.is_file() and not item.is_symlink(): out.write(item,item.relative_to(payload))
    out.write(base/'ca.pem','roots/ca.pem')
    out.write(base/'win-01.pem','client.pem')
    out.write(base/'win-01.key','client.key')
    out.write(base/'worker.token','worker.token')
    out.write(repo/'worker/start.py','start.py')
    out.writestr('peer.json',json.dumps({'mac':cfg['mac']}))
pub=x509.load_pem_x509_certificate((base/'controller.pem').read_bytes()).public_key()
pin=base64.b64encode(hashlib.sha256(pub.public_bytes(ser.Encoding.DER,ser.PublicFormat.SubjectPublicKeyInfo)).digest()).decode()
url=f"https://{cfg['mac']}:7443"
script=(repo/'deployment/install.ps1').read_text().replace('PIN_HERE',pin).replace('URL_HERE',url).replace('HASH_HERE',hashlib.sha256(bundle.read_bytes()).hexdigest()).encode()
class Enroll(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.client_address[0]!=cfg['windows'] or self.path not in ('/join','/worker.zip'):
            return self.send_error(403)
        zipped=self.path=='/worker.zip'
        self.send_response(200)
        self.send_header('Content-Length',str(bundle.stat().st_size if zipped else len(script)))
        self.send_header('Cache-Control','no-store')
        self.end_headers()
        if zipped:
            with bundle.open('rb') as f: shutil.copyfileobj(f,self.wfile)
            self.server.done=True
        else: self.wfile.write(script)
class Server(http.server.HTTPServer):
    done=False
    def get_request(self):
        conn,peer=super().get_request()
        if peer[0]!=cfg['windows']:
            conn.close()
            raise OSError('Unexpected peer')
        conn.settimeout(20)
        return ctx.wrap_socket(conn,server_side=True),peer
ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(base/'controller.pem',base/'controller.key')
try:
    with Server((cfg['mac'],7443),Enroll) as httpd:
        print('Public key pin:',pin,'script hash:',hashlib.sha256(script).hexdigest(),flush=True)
        httpd.timeout=2
        end=time.monotonic()+600
        while not httpd.done and time.monotonic()<end: httpd.handle_request()
finally:
    bundle.unlink(missing_ok=True)
