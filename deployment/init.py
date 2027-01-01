"""Create local controller state and a dedicated, private worker identity."""
from datetime import UTC, datetime, timedelta
from pathlib import Path
from ipaddress import ip_address
import json, os, secrets, shutil, subprocess, sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as ser
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID as Usage

os.umask(0o077)
base = Path.home()/'.local/share/qiu-test'
repo = Path(__file__).resolve().parents[1]
base.mkdir(exist_ok=True,parents=True)
if (base/'config.json').exists():
    raise SystemExit("Already configured")
mac, win = map(ip_address,sys.argv[1:3])
if not all(a.is_private and a.version == 4 and not a.is_loopback for a in (mac,win)):
    raise SystemExit('Use LAN addresses')
node = shutil.which('node')
if not node: raise SystemExit('Node 24 required')
def issue(name, parent=None, purpose=None):
    key = rsa.generate_private_key(public_exponent=65537,key_size=3072)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,name)])
    now = datetime.now(UTC)
    cert = (x509.CertificateBuilder().subject_name(subject)
            .issuer_name(parent[0].subject if parent else subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-timedelta(hours=24)).not_valid_after(now+timedelta(days=730))
            .add_extension(x509.BasicConstraints(ca=not parent,path_length=None),critical=True))
    if purpose:
        cert = cert.add_extension(x509.ExtendedKeyUsage([purpose]),critical=False)
    if purpose == Usage.SERVER_AUTH:
        cert = cert.add_extension(x509.SubjectAlternativeName([x509.IPAddress(mac),x509.DNSName(name)]),False)
    return cert.sign(parent[1] if parent else key,hashes.SHA256()),key
ca = issue('QiuTest private CA')
(base/'ca.pem').write_bytes(ca[0].public_bytes(ser.Encoding.PEM))
for role,purpose in [('controller',Usage.SERVER_AUTH),('win-01',Usage.CLIENT_AUTH)]:
    cert,key = issue(role,ca,purpose)
    (base/(role+'.pem')).write_bytes(cert.public_bytes(ser.Encoding.PEM))
    (base/(role+'.key')).write_bytes(key.private_bytes(ser.Encoding.PEM,ser.PrivateFormat.TraditionalOpenSSL,ser.NoEncryption()))
for name in ['api','buildbot','worker']:
    (base/(name+'.token')).write_text(secrets.token_hex(32))
if not (base/'master/buildbot.tac').exists():
    subprocess.run([repo/'.venv/bin/buildbot','create-master','-r',base/'master'],check=True)
(base/'config.json').write_text(json.dumps(dict(mac=str(mac),windows=str(win),repo=str(repo),
    project=str(repo.parent/'qiuge-helper'),node=node),indent=2))
(base/'master/master.cfg').symlink_to(repo/'controller/master.cfg')
