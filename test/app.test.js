// Runs the real app against a real PM2 daemon. The daemon has its own temporary
// home, so the PM2 processes of the person running the tests are never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'node_modules', 'pm2', 'bin', 'pm2');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-'));
const env = { ...process.env, PM2_HOME: home };
const marker = path.join(home, 'probe-ran');
const demo = path.join(home, 'demo.js');
const probe = path.join(home, 'probe.js');
const apps = [];

const pm2 = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env });
const header = { 'X-PM2-WebUI': '1' };

async function processes() {
    const { stdout } = await pm2('jlist');
    return JSON.parse(stdout.slice(stdout.indexOf('[{')));
}
const processNamed = async name => (await processes()).find(proc => proc.name === name);

function freePort() {
    return new Promise(resolve => {
        const server = net.createServer().listen(0, () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

async function startApp(whitelist) {
    const port = await freePort();
    const conf = whitelist ? { 'pm2-webui': JSON.stringify({ IP_WHITELIST: whitelist }) } : {};
    const child = spawn(process.execPath, ['index.js'], {
        cwd: root, env: { ...env, ...conf, PM2_WEBUI_PORT: String(port) }
    });
    const app = { port, child, log: '' };
    apps.push(app);
    await new Promise((resolve, reject) => {
        const read = data => {
            app.log += data;
            if (app.log.includes('App is listening')) resolve();
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
        child.on('exit', () => reject(new Error(app.log)));
    });
    return app;
}

function request(app, url, { method = 'GET', headers = {}, host = '127.0.0.1' } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port: app.port, path: url, method, headers, agent: false }, res => {
            let body = '';
            res.on('data', data => { body += data; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.setTimeout(20000, () => req.destroy(new Error(`no answer: ${url}`)));
        req.on('error', reject);
        req.end();
    });
}
const manage = (app, name, action) =>
    request(app, `/manage/${encodeURIComponent(name)}/${action}`, { method: 'POST', headers: header });

let app;

before(async () => {
    fs.writeFileSync(demo, 'setInterval(() => {}, 1000);');
    fs.writeFileSync(probe, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); setInterval(() => {}, 1000);`);
    for (const name of ['demo', 'other', 'api.js', 'worker.json', "it's"]) {
        await pm2('start', demo, '--name', name);
    }
    app = await startApp();
});

after(async () => {
    apps.forEach(item => item.child.kill());
    await pm2('kill');
    fs.rmSync(home, { recursive: true, force: true });
});

test('stop, start and restart work on a process PM2 has', async () => {
    assert.equal((await manage(app, 'demo', 'stop')).body, 'Process demo stopped');
    assert.equal((await processNamed('demo')).pm2_env.status, 'stopped');
    assert.equal((await request(app, '/state/demo')).body, 'stopped');

    assert.equal((await manage(app, 'demo', 'start')).body, 'Process demo started');
    assert.equal((await processNamed('demo')).pm2_env.status, 'online');

    const { restart_time: count } = (await processNamed('demo')).pm2_env;
    assert.equal((await manage(app, 'demo', 'restart')).status, 200);
    assert.equal((await processNamed('demo')).pm2_env.restart_time, count + 1);
});

test('names that look like files work and touch only that process', async () => {
    for (const name of ['api.js', 'worker.json', "it's"]) {
        assert.equal((await manage(app, name, 'stop')).status, 200, name);
        assert.equal((await processNamed(name)).pm2_env.status, 'stopped', name);
        assert.equal((await manage(app, name, 'start')).status, 200, name);
        assert.equal((await processNamed(name)).pm2_env.status, 'online', name);
    }
    assert.equal((await processNamed('other')).pm2_env.restart_time, 0);
});

test('a file path, "all", a pattern, an id or a namespace is refused', async () => {
    const before = (await processes()).map(proc => [proc.name, proc.pid]);
    for (const name of [probe, 'all', '/.*/', '0', 'default', '-', 'nope']) {
        for (const action of ['start', 'stop', 'restart']) {
            assert.equal((await manage(app, name, action)).status, 404, `${name} ${action}`);
        }
    }
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual((await processes()).map(proc => [proc.name, proc.pid]), before);
});

test('another website cannot trigger an action', async () => {
    const { pid } = await processNamed('demo');
    assert.equal((await request(app, '/manage/demo/stop')).status, 405);
    assert.equal((await request(app, '/manage/demo/stop', { method: 'POST' })).status, 403);
    const preflight = await request(app, '/manage/demo/stop', {
        method: 'OPTIONS', headers: { Origin: 'http://example.com', 'Access-Control-Request-Method': 'POST' }
    });
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    assert.equal((await processNamed('demo')).pid, pid);
    assert.equal((await request(app, '/')).headers['x-frame-options'], 'SAMEORIGIN');
});

test('an unknown action is refused', async () => {
    for (const action of ['delete', 'constructor']) {
        assert.equal((await manage(app, 'demo', action)).status, 400);
    }
});

test('an unknown name gives 404 and the app keeps running', async () => {
    assert.equal((await request(app, '/state/nope')).status, 404);
    assert.equal((await request(app, '/states')).status, 200);
});

test('overlapping requests are all answered', async () => {
    for (let round = 0; round < 5; round++) {
        const answers = await Promise.all(Array.from({ length: 30 }, (_, i) =>
            request(app, ['/states', '/', '/state/other'][i % 3])));
        assert.deepEqual(answers.filter(answer => answer.status !== 200), []);
    }
    const mixed = await Promise.all([manage(app, 'demo', 'restart'), request(app, '/states'),
        manage(app, 'other', 'restart'), request(app, '/'), manage(app, 'nope', 'stop')]);
    assert.deepEqual(mixed.map(answer => answer.status), [200, 200, 200, 200, 404]);
});

test('the page keeps a quote in a name out of the script', async () => {
    const { body } = await request(app, '/');
    assert.match(body, /data-name="it&#39;s" onclick="manageProcess\(this\.dataset\.name, 'stop'\)"/);
});

const lan = Object.values(os.networkInterfaces()).flat()
    .find(item => item.family === 'IPv4' && !item.internal)?.address;

test('without a whitelist only this computer gets in', async () => {
    assert.equal((await request(app, '/states', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request(app, '/states', { headers: { Host: 'localhost:3333' } })).status, 200);
});

test('without a whitelist another address is refused', { skip: !lan }, async () => {
    assert.equal((await request(app, '/states', { host: lan, headers: { Host: 'localhost' } })).status, 403);
});

test('the whitelist takes plain IPv4 addresses', async () => {
    const listed = await startApp('10.9.9.9, 127.0.0.1');
    assert.equal((await request(listed, '/states')).status, 200);
    const mapped = await startApp('::ffff:127.0.0.1');
    assert.equal((await request(mapped, '/states')).status, 200);
    const other = await startApp('10.9.9.9');
    assert.equal((await request(other, '/states')).status, 403);
    assert.equal((await request(other, '/states', { headers: { 'X-Forwarded-For': '10.9.9.9' } })).status, 403);
});

test('a listed address gets in from the network', { skip: !lan }, async () => {
    const listed = await startApp(lan);
    assert.equal((await request(listed, '/states', { host: lan })).status, 200);
    assert.equal((await request(listed, '/states')).status, 403);
});
