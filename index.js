const express = require('express');
const path = require('path');
const pmx = require('pmx').init(); // Initialize PMX
const pm2 = require('pm2');
const chalk = require('chalk');

const app = express();


// Port to listen on
const PORT = Number(process.env.PM2_WEBUI_PORT) || 3333;

// How long one PM2 operation may take before the request gives up on it
const PM2_TIMEOUT_MS = 30000;

// IP whitelist. While it is null, only this computer is allowed in.
let ipWhitelist = null;

// Node reports an IPv4 client as "::ffff:127.0.0.1" on an IPv6 socket. Compare
// plain IPv4 addresses, and treat both loopback addresses as the same one.
function normaliseIp(ip) {
    let address = String(ip || '').trim().toLowerCase();
    if (address.startsWith('::ffff:') && address.includes('.')) {
        address = address.slice('::ffff:'.length);
    }
    return address === '::1' ? '127.0.0.1' : address;
}

// Fetch configuration using PM2 Keymetrics
pmx.initModule({}, (err, conf) => {
    if (conf && conf.IP_WHITELIST) {
        console.log("Configuration :");
        console.table(conf);
        ipWhitelist = String(conf.IP_WHITELIST).split(',').map(normaliseIp).filter(Boolean);
    } else {
        console.warn(chalk.yellow('Warning: IP whitelist not configured, so only this computer can connect. \n\r Set the whitelist using `pm2 set pm2-webui:IP_WHITELIST "127.0.0.1,192.168.1.1"`'));
    }
});

// Custom logging middleware
app.use((req, res, next) => {
    // Capture the start time
    const startTime = process.hrtime();

    // Function to log details
    const logDetails = () => {
        const diff = process.hrtime(startTime);
        const responseTime = diff[0] * 1e3 + diff[1] * 1e-6; // Convert to milliseconds

        console.log(`Path: ${req.path} | IP: ${req.ip} | X-Forwarded-For: ${req.headers['x-forwarded-for'] || 'N/A'} | Status: ${res.statusCode} | Response Time: ${responseTime.toFixed(3)} ms`);
    };

    // Hook into the finish event of the response
    res.on('finish', logDetails);

    // Proceed to the next middleware
    next();
});




// Middleware for IP Whitelisting
const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

app.use((req, res, next) => {
    const clientIp = normaliseIp(req.ip || req.socket.remoteAddress);
    const allowed = ipWhitelist
        ? ipWhitelist.includes(clientIp)
        // The host name is checked too, so that a website whose name points at
        // this computer cannot use the visitor's browser to get in.
        : clientIp === '127.0.0.1' && LOCAL_HOSTNAMES.includes(req.hostname);

    if (!allowed) {
        return res.status(403).send('Access Denied');
    }
    // Other websites may not show this page inside theirs
    res.set('X-Frame-Options', 'SAMEORIGIN');
    next();
});


app.use(express.static(path.join(__dirname, 'public')));

app.set('view engine', 'ejs');

// Turn a PM2 call that takes a callback into a promise with a time limit
function callPm2(call) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('PM2 did not answer in time')), PM2_TIMEOUT_MS);
        call((err, result) => {
            clearTimeout(timer);
            if (err) {
                reject(err instanceof Error ? err : new Error(err.message || String(err)));
            } else {
                resolve(result);
            }
        });
    });
}

// The pm2 library holds one shared connection. Requests that overlap would close
// it under each other, so each one waits for its turn.
let queue = Promise.resolve();

function withPm2(task) {
    const run = queue.then(async () => {
        try {
            await callPm2(cb => pm2.connect(cb));
            return await task();
        } finally {
            await callPm2(cb => pm2.disconnect(cb)).catch(err => console.error(err));
        }
    });
    queue = run.catch(() => {});
    return run;
}

const readProcesses = () => callPm2(cb => pm2.list(cb));

// Requests that arrive while a listing is pending share its result
let pendingList = null;

function listProcesses() {
    if (!pendingList) {
        pendingList = withPm2(readProcesses).finally(() => { pendingList = null; });
    }
    return pendingList;
}

function sendError(res, err) {
    console.error(err);
    res.status(err.status || 500).type('text').send(err.message);
}

function notFound(name) {
    const err = new Error(`Process ${name} not found`);
    err.status = 404;
    return err;
}

const ACTIONS = {
    start: { method: 'restart', done: 'started' }, // PM2 starts a known process by restarting it
    stop: { method: 'stop', done: 'stopped' },
    restart: { method: 'restart', done: 'restarted' }
};

app.post('/manage/:processname/:action', async function(req, res) {
    // A browser does not let another website send this header
    if (!req.get('X-PM2-WebUI')) {
        return res.status(403).send('Missing X-PM2-WebUI header');
    }

    const name = req.params.processname;
    const action = Object.hasOwn(ACTIONS, req.params.action) ? ACTIONS[req.params.action] : null;
    if (!action) {
        return res.status(400).send('Invalid action');
    }

    try {
        await withPm2(async () => {
            // Only processes PM2 already has, by exact name. PM2 itself also takes
            // file paths, patterns and "all", so it is given ids and not the name.
            const found = (await readProcesses()).filter(proc => proc.name === name);
            if (found.length === 0) {
                throw notFound(name);
            }
            // PM2 reloads a module's settings only when it is restarted by name
            const isModule = found.some(proc => proc.pm2_env.pmx_module);
            for (const target of isModule ? [name] : found.map(proc => proc.pm_id)) {
                await callPm2(cb => pm2[action.method](target, cb));
            }
        });
        console.log(`Process ${name} ${action.done}`);
        res.type('text').send(`Process ${name} ${action.done}`);
    } catch (err) {
        sendError(res, err);
    }
});

app.all('/manage/:processname/:action', function(req, res) {
    res.set('Allow', 'POST').status(405).send('Use POST');
});

app.get('/state/:processname', async function(req, res) {
    try {
        const name = req.params.processname;
        const proc = (await listProcesses()).find(item => item.name === name);
        if (!proc) {
            throw notFound(name);
        }
        console.log(`Process ${name} state: ${proc.pm2_env.status}`);
        res.send(proc.pm2_env.status);
    } catch (err) {
        sendError(res, err);
    }
});


app.get('/states', async function(req, res) {
    try {
        const list = await listProcesses();
        const processList = list.filter(proc => proc.name !== path.basename(__filename, '.js'));
        res.send(processList.map(proc => ({
            name: proc.name,
            status: proc.pm2_env.status,
            cpu: proc.monit.cpu,
            memory: (proc.monit.memory / 1024 / 1024).toFixed(2),
            restart_time: proc.pm2_env.restart_time
        })));
    } catch (err) {
        sendError(res, err);
    }
});


app.get('/', async function(req, res) {
    try {
        const list = await listProcesses();
        console.log('Listing processes');
        const processList = list.filter(proc => proc.name !== path.basename(__filename, '.js') &&
            proc.name !== 'pm2-webui');
        res.render('list', { processList });
    } catch (err) {
        sendError(res, err);
    }
});

app.listen(PORT, function() {
    console.log(`App is listening on port ${PORT}`);
});
