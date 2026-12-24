"""Build an allowlisted offline Windows release and smoke-test it outside the source tree."""
import hashlib
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import tarfile
import tempfile
import os
import time
import urllib.request
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parent.parent
version = '24.24.0'
archive = root / 'Memory-Hub-Windows-x64.zip'
tmp_archive = root / f'.test-mh-release-{os.getpid()}.zip'
prefix = 'Memory-Hub/'
tarball = root / f'node-win-x64-{version}.tgz'

def valid_license(data):
    return bool(data) and len(data) > 50000 and b'Permission is hereby granted' in data

def read_node_license():
    override = os.environ.get('NODE_LICENSE_PATH')
    if override and Path(override).is_file():
        data = Path(override).read_bytes()
        if valid_license(data):
            return data
    with tarfile.open(tarball, 'r:gz') as tg:
        for member in tg.getmembers():
            if member.isfile() and member.name.lower().endswith('/license'):
                data = tg.extractfile(member).read()
                if valid_license(data):
                    return data
    if archive.is_file():
        with ZipFile(archive) as existing:
            name = prefix + 'runtime/LICENSE.txt'
            if name in existing.namelist():
                data = existing.read(name)
                if valid_license(data):
                    return data
    data = subprocess.check_output(['node','--input-type=module','-e',
        f'const r=await fetch("https://raw.githubusercontent.com/nodejs/node/v{version}/LICENSE",{{signal:AbortSignal.timeout(20000)}});if(!r.ok)process.exit(1);process.stdout.write(await r.text())'])
    assert valid_license(data), 'Failed to obtain valid Node.js LICENSE'
    return data

digests = {}

def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def add(file, relative=None):
    file = Path(file)
    assert file.is_file() and not file.is_symlink() and file.resolve().is_relative_to(root)
    rel = Path(relative) if relative else file.relative_to(root)
    assert not rel.is_absolute() and '..' not in rel.parts
    assert rel.parts[0] not in {'data', '.git'}
    assert not re.search(r'(^|/)(?:\.env.*|auth\.json|providers\.json|secrets?|.*\.(?:key|db|log|pem|bundle\.json))$', rel.as_posix(), re.I)
    digests[rel.as_posix()] = digest(file)
    z.write(file, prefix + rel.as_posix())

native = root / '.test-windows-app'
subprocess.run([sys.executable, root/'desktop/windows/build.py'], cwd=root, check=True)
native_lock = json.loads((root/'desktop/windows/webview2.lock.json').read_text(encoding='utf8'))
desktop_files = ['Memory Hub.exe', 'Memory Hub.exe.config', *(item['target'] for item in native_lock['files'])]
extensions = {'.js','.jsx','.mjs','.ts','.sql','.html','.css','.svg','.ico','.py','.webp','.woff2'}
node_license = read_node_license()
try:
    with ZipFile(tmp_archive, 'w', compression=ZIP_DEFLATED, compresslevel=6) as z:
        for name in desktop_files:
            add(native/name, name)
        for f in ('package.json','package-lock.json','Start Memory Hub.cmd','README.md','BACKUPS.md','VERSIONING.md','MCP.md','API.md','vite.config.mjs',
                  'CHANGELOG.md','CONTRIBUTING.md','web/public/hub.svg','web/public/sources/LICENSE.txt',
                  'web/public/geist-LICENSE.txt','web/public/noto-sans-sc-LICENSE.txt',
                  'design/Memory-Hub-Overview.png','design/Memory-Hub-Auto-Import.png'):
            add(root/f)
        for folder in ('server','dist','scripts','tests'):
            for p in sorted((root/folder).rglob('*')):
                if any(s.startswith('.') for s in p.relative_to(root).parts): continue
                if folder == 'tests' and not p.match('mcp*.test.ts'): continue
                if folder == 'scripts' and p.name not in ('launch.mjs', 'backup-tick.mjs'): continue
                if p.suffix in extensions or p.name.endswith('LICENSE.txt'):
                    add(p)
        packages = json.loads((root/'package-lock.json').read_text(encoding='utf8'))['packages']
        for name,info in packages.items():
            if not name or info.get('dev'): continue
            if name in {'node_modules/react', 'node_modules/react-dom', 'node_modules/scheduler', 'node_modules/lucide-react', 'node_modules/diff'}:
                add(root/name/'LICENSE')
                continue
            assert name.startswith('node_modules/') and '..' not in name.split('/')
            path = root/name
            if not path.exists() and info.get('optional'): continue
            assert (path/'package.json').exists(),name
            for p in sorted(path.rglob('*')):
                if p.is_file() and 'node_modules' not in p.relative_to(path).parts and not p.name.startswith('.'):
                    add(p)
        with tarfile.open(tarball,'r:gz') as tg:
            runtime=tg.extractfile('package/bin/node.exe').read()
            assert runtime[:2]==b'MZ' and len(runtime)>30_000_000
            z.writestr(prefix+'runtime/node.exe',runtime)
            z.writestr(prefix+'runtime/LICENSE.txt',node_license)
            digests['runtime/node.exe'] = hashlib.sha256(runtime).hexdigest()
            digests['runtime/LICENSE.txt'] = hashlib.sha256(node_license).hexdigest()
        manifest = ''.join(f'{value}  {name}\n' for name, value in sorted(digests.items()))
        z.writestr(prefix+'SHA256SUMS.txt', manifest.encode('utf-8'))

    with tempfile.TemporaryDirectory(dir=root.parent,prefix='.test-mh-release-') as temp:
        with ZipFile(tmp_archive) as z:
            assert z.testzip() is None and len(set(z.namelist()))==len(z.namelist())
            assert not any(n.startswith(prefix+'data/') or n.endswith(('.db','.db-shm','.db-wal','.env','.tgz')) for n in z.namelist())
            z.extractall(temp)
        app=Path(temp)/'Memory-Hub'
        assert (app/'SHA256SUMS.txt').read_bytes() == manifest.encode('utf-8')
        assert {p.relative_to(app).as_posix() for p in app.rglob('*') if p.is_file()} == set(digests) | {'SHA256SUMS.txt'}
        for name, expected in digests.items():
            assert digest(app/name) == expected, name
        print('Verified extracted files against SHA-256 manifest:', len(digests))
        # Also catch edits during packaging, including changes to source or tests
        # made in parallel with the release. No real user data is used here.
        for name, expected in digests.items():
            if name.startswith('runtime/'): continue
            original = (native if name in desktop_files else root) / name
            assert digest(original) == expected, name
        assert 'dist/tape.webp' in digests and any(name.endswith('.woff2') for name in digests)
        for entry in ('session-start.mjs','context.mjs','decisions.mjs','refresh.mjs','setup.mjs','alma.mjs'):
            assert 'server/agents/' + entry in digests, entry
        node=app/'runtime/node.exe'
        env={k:v for k,v in os.environ.items() if k.upper() in {'SYSTEMROOT','TEMP','TMP','USERPROFILE','PATH','APPDATA','LOCALAPPDATA','COMSPEC','WINDIR'}}
        assert subprocess.check_output([node,'--version'],env=env).decode().strip()=='v'+version
        with socket.socket() as s:
            s.bind(('127.0.0.1',0)); port=s.getsockname()[1]
        env.update(PORT=str(port),MH_NO_OPEN='1')
        # Use the actual batch entry point. Terminate only our test process tree.
        launcher=subprocess.Popen([str(app/'Start Memory Hub.cmd')],cwd=app,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.STDOUT)
        try:
            client=urllib.request.build_opener(urllib.request.ProxyHandler({}))
            url='http://127.0.0.1:'+str(port)
            for _ in range(80):
                if launcher.poll() is not None: raise RuntimeError('Portable launcher exited early')
                try:
                    with client.open(url+'/api/state',timeout=1) as res: state=json.load(res)
                    break
                except OSError: time.sleep(.125)
            else: raise RuntimeError('Portable startup timeout')
            assert state['stats']['sessions']==0 and not state['memories'] and len(state['tools'])>=3
            assert Path(state['mcp']['mcpServers']['memory-hub']['command']).resolve()==node.resolve()
            with client.open(url+'/') as res: html=res.read().decode()
            assert '<title>Memory Hub' in html
            assets=re.findall(r'(?:src|href)="(/assets/[^"]+)"',html)
            assert len(assets)>=2
            for asset in assets:
                with client.open(url+asset) as r: assert r.status==200 and len(r.read())>5000
            for icon in ('hub.svg', 'Memory-Hub.ico', 'tape.webp'):
                with client.open(url+'/'+icon) as r:
                    assert r.read() == (root/'web/public'/icon).read_bytes(), icon
            print('Portable Windows launcher, clean database, static assets and app icons OK')
            # Prove a real restore with the bundled runtime, on a disposable copy only.
            def api(path, body=None):
                data = json.dumps(body).encode() if body is not None else None
                req = urllib.request.Request(url+'/api'+path, data=data,
                    headers={'Content-Type':'application/json', 'Origin':url})
                with client.open(req,timeout=30) as response:
                    return json.load(response)
            before = api('/backups')
            assert before['enabled'] is False and not before['history']
            record = api('/memories', {'title':'Portable restore test','content':'before snapshot','category':'personal'})
            api('/backups/run', {})
            snap = api('/backups')['history'][0]
            assert snap['status']=='ok' and snap['bytes']>0
            api('/backups/'+snap['id']+'/verify', {})
            api('/memories/'+record['id'], {'action':'edit','content':'after snapshot','reason':'isolation check'})
            restored = Path(api('/backups/'+snap['id']+'/restore', {'confirm':True})['path']).resolve()
            assert restored.is_dir() and restored.is_relative_to(app)
            restored = (restored / 'memory-hub.db').resolve()
            assert restored.is_file() and restored.is_relative_to(app) and restored != (app/'data/memory-hub.db').resolve()
            code = """const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], {readOnly:true});
const entry = db.prepare('SELECT content FROM memories WHERE id=?').get(process.argv[2]);
db.close(); if (entry?.content !== 'before snapshot') process.exit(1);"""
            subprocess.run([node,'-e',code,restored,record['id']],check=True,env=env,cwd=app,timeout=10)
            assert api('/memories/'+record['id'])['content']=='after snapshot'
            print('Portable snapshot, verify and isolated recovery OK')
        finally:
            if launcher.poll() is None:
                subprocess.run(['taskkill.exe','/T','/F','/PID',str(launcher.pid)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
                launcher.wait(timeout=8)
        frames=[{'jsonrpc':'2.0','id':1,'method':'initialize','params':{'protocolVersion':'2025-06-18','capabilities':{},'clientInfo':{'name':'release-check','version':'1'}}},{'jsonrpc':'2.0','method':'notifications/initialized'},{'jsonrpc':'2.0','id':2,'method':'tools/list'}]
        data=''.join(json.dumps(r)+'\n' for r in frames)
        result=subprocess.run([node,app/'server/mcp.ts'],input=data,capture_output=True,text=True,encoding='utf8',env=env,cwd=temp,timeout=10,check=True)
        replies=list(map(json.loads,result.stdout.splitlines()))
        assert len(replies)==2 and len(replies[1]['result']['tools'])==10
        print('Portable MCP handshake and 10 tools OK')
        mcp_tests = sorted((app/'tests').glob('mcp*.test.ts'))
        assert len(mcp_tests) >= 2
        check = subprocess.run([node, '--test', *mcp_tests], cwd=app, env=env, timeout=50,
                               capture_output=True, encoding='utf-8', errors='replace')
        if check.returncode:
            raise RuntimeError('Portable MCP tests failed: ' + check.stdout[-1200:])
        print('Portable stdio MCP tests passed, including search, resume and coverage calls')
    os.replace(tmp_archive, archive)
    print(archive.name,archive.stat().st_size,'bytes',hashlib.file_digest(archive.open('rb'),'sha256').hexdigest())
finally:
    if tmp_archive.exists():
        tmp_archive.unlink()
