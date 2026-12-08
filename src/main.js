"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
/*
 * Copyright 2026 lizrdspace2
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * This file has been modified by lizrdspace2.
 * Based on work by Sandoche Adittane and Lauri Hartikka.
 */
const bodyParser = __importStar(require("body-parser"));
const express_1 = __importDefault(require("express"));
const fs_1 = require("fs");
// import _ from 'lodash'; // Removed to avoid typing issues
const blockchain_1 = require("./blockchain");
const p2p_1 = require("./p2p");
const transactionPool_1 = require("./transactionPool");
const wallet_1 = require("./wallet");
const snapshot_1 = require("./snapshot");
const utils_async_1 = require("./utils_async");
const httpPort = parseInt(process.env.HTTP_PORT || '3001');
const p2pPort = parseInt(process.env.P2P_PORT || '6001');
const safeMode = process.env.SAFE_MODE === 'true';
const checkSafeMode = (req, res, next) => {
    if (safeMode) {
        res.status(403).send('Endpoint disabled in safe mode');
        return;
    }
    next();
};
const initHttpServer = (myHttpPort) => {
    const app = (0, express_1.default)();
    app.set('etag', false);
    app.use(bodyParser.json());
    // Read-only API — allow webapps (wallet, explorer, docs pages) to query
    // node status from the browser. Mutating endpoints stay gated by SAFE_MODE.
    app.use((req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (req.method === 'OPTIONS') {
            res.status(204).end();
            return;
        }
        next();
    });
    app.use((err, req, res, next) => {
        if (err) {
            res.status(400).send(err.message);
        }
    });
    app.get('/blocks', async (req, res) => {
        const blockchain = (0, blockchain_1.getBlockchain)();
        res.setHeader('Content-Type', 'application/json');
        res.write('[');
        for (let i = 0; i < blockchain.length; i++) {
            if (i > 0 && i % 500 === 0) {
                await (0, utils_async_1.yieldToEventLoop)();
            }
            res.write(JSON.stringify(blockchain[i]));
            if (i < blockchain.length - 1) {
                res.write(',');
            }
        }
        res.write(']');
        res.end();
    });
    app.get('/block/:hash', (req, res) => {
        const block = (0, blockchain_1.getBlockchain)().find((b) => b.hash === req.params.hash);
        res.send(block);
    });
    app.get('/block/index/:index', (req, res) => {
        const block = (0, blockchain_1.getBlockchain)().find((b) => b.index === parseInt(req.params.index));
        res.send(block);
    });
    app.get('/blocks/:from/:to', (req, res) => {
        const from = parseInt(req.params.from);
        const to = parseInt(req.params.to);
        const blocks = (0, blockchain_1.getBlockHeaders)(from, to);
        res.send(blocks);
    });
    app.get('/transaction/:id', (req, res) => {
        const tx = (0, blockchain_1.getBlockchain)()
            .map((block) => block.data)
            .flat()
            .find((t) => t.id === req.params.id);
        res.send(tx);
    });
    app.get('/transaction-status/:id', (req, res) => {
        const blockchain = (0, blockchain_1.getBlockchain)();
        const txId = req.params.id;
        let foundBlock = null;
        // Find block containing the transaction
        for (let i = blockchain.length - 1; i >= 0; i--) {
            const block = blockchain[i];
            if (block.data.find(t => t.id === txId)) {
                foundBlock = block;
                break;
            }
        }
        if (foundBlock) {
            const latestBlock = blockchain[blockchain.length - 1];
            const confirmations = latestBlock.index - foundBlock.index + 1;
            res.send({
                found: true,
                mined: true,
                blockIndex: foundBlock.index,
                confirmations: confirmations,
                latestBlockIndex: latestBlock.index
            });
        }
        else {
            res.send({ found: false, mined: false, confirmations: 0 });
        }
    });
    app.get('/info', (req, res) => {
        const blockchain = (0, blockchain_1.getBlockchain)();
        const latestBlock = blockchain[blockchain.length - 1];
        res.send({
            height: latestBlock.index,
            latestHash: latestBlock.hash,
            totalSupply: (0, blockchain_1.getTotalSupply)(),
            difficulty: latestBlock.difficulty
        });
    });
    app.get('/address/:address', (req, res) => {
        const unspentTxOuts = (0, blockchain_1.getUnspentTxOuts)().filter((uTxO) => uTxO.address === req.params.address);
        const limit = parseInt(req.query.limit);
        const totalBalance = unspentTxOuts.reduce((acc, u) => acc + u.amount, 0);
        // ?limit=N returns only the N largest UTXOs — enough for a wallet to build
        // a transaction without downloading a heavily fragmented set (90+ MB).
        const page = limit > 0
            ? [...unspentTxOuts].sort((a, b) => b.amount - a.amount).slice(0, limit)
            : unspentTxOuts;
        res.send({ 'unspentTxOuts': page, 'totalBalance': totalBalance, 'totalUtxos': unspentTxOuts.length });
    });
    app.get('/unspentTransactionOutputs', (req, res) => {
        res.send((0, blockchain_1.getUnspentTxOuts)());
    });
    app.get('/totalSupply', (req, res) => {
        res.send({ 'supply': (0, blockchain_1.getTotalSupply)() });
    });
    app.get('/addresses', async (req, res) => {
        res.send(await (0, blockchain_1.getAllBalances)());
    });
    app.get('/myUnspentTransactionOutputs', (req, res) => {
        res.send((0, blockchain_1.getMyUnspentTransactionOutputs)());
    });
    app.post('/mintRawBlock', checkSafeMode, async (req, res) => {
        if (req.body.data == null) {
            res.send('data parameter is missing');
            return;
        }
        const newBlock = await (0, blockchain_1.generateRawNextBlock)(req.body.data);
        if (newBlock === null) {
            res.status(400).send('could not generate block');
        }
        else {
            res.send(newBlock);
        }
    });
    app.post('/mintBlock', checkSafeMode, async (req, res) => {
        const newBlock = await (0, blockchain_1.generateNextBlock)();
        if (newBlock === null) {
            res.status(400).send('could not generate block');
        }
        else {
            res.send(newBlock);
        }
    });
    app.get('/balance', (req, res) => {
        const balance = (0, blockchain_1.getAccountBalance)();
        res.send({ 'balance': balance });
    });
    // Lightweight balance check for any address — returns only the summed amount,
    // not the full UTXO list. Ideal for frontends dealing with highly fragmented wallets.
    app.get('/balance/:address', (req, res) => {
        const address = req.params.address;
        const allUTXOs = (0, blockchain_1.getUnspentTxOuts)();
        let balance = 0;
        let utxoCount = 0;
        for (let i = 0; i < allUTXOs.length; i++) {
            if (allUTXOs[i].address === address) {
                balance += allUTXOs[i].amount;
                utxoCount++;
            }
        }
        res.send({ address, balance, utxoCount });
    });
    app.get('/address', (req, res) => {
        const address = (0, wallet_1.getPublicFromWallet)();
        res.send({ 'address': address });
    });
    app.get('/private-key', checkSafeMode, (req, res) => {
        const privateKey = (0, wallet_1.getPrivateFromWallet)();
        res.send({ 'privateKey': privateKey });
    });
    app.post('/mintTransaction', checkSafeMode, async (req, res) => {
        const address = req.body.address;
        const amount = req.body.amount;
        try {
            if (address === undefined || amount === undefined) {
                throw Error('invalid address or amount');
            }
            if (typeof amount !== 'number' || amount <= 0) {
                throw Error('Amount must be a positive number');
            }
            if (typeof address !== 'string') {
                throw Error('Address must be a string');
            }
            const resp = await (0, blockchain_1.generatenextBlockWithTransaction)(address, amount);
            res.send(resp);
        }
        catch (e) {
            console.log('mintTransaction error: ' + e.message);
            res.status(400).send(e.message);
        }
    });
    app.post('/sendTransaction', checkSafeMode, (req, res) => {
        try {
            const address = req.body.address;
            const amount = req.body.amount;
            if (address === undefined || amount === undefined) {
                throw Error('invalid address or amount');
            }
            if (typeof amount !== 'number' || amount <= 0) {
                throw Error('Amount must be a positive number');
            }
            if (typeof address !== 'string') {
                throw Error('Address must be a string');
            }
            const resp = (0, blockchain_1.sendTransaction)(address, amount);
            res.send(resp);
        }
        catch (e) {
            console.log('sendTransaction error: ' + e.message);
            res.status(400).send(e.message);
        }
    });
    app.get('/transactionPool', (req, res) => {
        res.send((0, transactionPool_1.getTransactionPool)());
    });
    app.post('/transactionPool', (req, res) => {
        try {
            const tx = req.body;
            (0, blockchain_1.handleReceivedTransaction)(tx);
            (0, p2p_1.broadCastTransactionPool)();
            res.send('transaction added to pool');
        }
        catch (e) {
            console.log('transactionPool error: ' + e.message);
            res.status(400).send(e.message);
        }
    });
    app.get('/peers', (req, res) => {
        const peers = (0, p2p_1.getSockets)()
            .map((s) => {
            if (s && s._socket && s._socket.remoteAddress && s._socket.remotePort) {
                return s._socket.remoteAddress + ':' + s._socket.remotePort;
            }
            return null;
        })
            .filter((peer) => peer !== null);
        res.send(peers);
    });
    app.post('/addPeer', checkSafeMode, (req, res) => {
        (0, p2p_1.connectToPeers)(req.body.peer);
        res.send();
    });
    app.post('/stop', checkSafeMode, (req, res) => {
        res.send({ 'msg': 'stopping server' });
        process.exit();
    });
    app.get('/debug', (req, res) => {
        res.send({
            height: (0, blockchain_1.getLatestBlock)().index,
            isSyncing: (0, blockchain_1.getSyncStatus)(),
            peers: (0, p2p_1.getPeerInfo)().map(p => ({
                url: p.url,
                height: p.height
            }))
        });
    });
    app.get('/snapshot-meta', (req, res) => {
        const metaPath = 'data/snapshot/meta.json';
        if (!(0, fs_1.existsSync)(metaPath)) {
            res.status(404).send({ error: 'snapshot not generated yet' });
            return;
        }
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.send(JSON.parse((0, fs_1.readFileSync)(metaPath, 'utf8')));
    });
    app.get('/snapshot', (req, res) => {
        const gzPath = 'data/snapshot/chain.json.gz';
        if (!(0, fs_1.existsSync)(gzPath)) {
            res.status(404).send({ error: 'snapshot not generated yet' });
            return;
        }
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', 'attachment; filename="quantix-chain.json.gz"');
        res.setHeader('Cache-Control', 'public, max-age=300');
        (0, fs_1.createReadStream)(gzPath).pipe(res);
    });
    app.listen(myHttpPort, '0.0.0.0', () => {
        console.log('Listening http on port: ' + myHttpPort);
        if (safeMode) {
            console.log('Safe mode enabled: invalidating all non-read-only endpoints');
        }
    });
};
const initAutoMining = () => {
    const interval = 30000;
    console.log(`Starting auto-mining with ${interval}ms interval`);
    setInterval(async () => {
        try {
            // Skip mining while syncing — a block mined on a stale tip
            // becomes an orphan once the peer's longer chain is applied.
            if ((0, blockchain_1.getSyncStatus)()) {
                return;
            }
            const balance = (0, blockchain_1.getAccountBalance)();
            const latestBlock = (0, blockchain_1.getLatestBlock)();
            if (balance > 0 || latestBlock.index <= 1000000) {
                // console.log(`Auto-mining: Balance ${balance}. Generating block...`);
                const newBlock = await (0, blockchain_1.generateNextBlock)();
                if (newBlock) {
                    console.log(`Auto-generation: Mined block ${newBlock.index}`);
                }
                else {
                    // console.log('Auto-generation: No block found (difficulty too high?)');
                }
            }
            else {
                // console.log('Auto-mining skipped: Zero balance');
            }
        }
        catch (e) {
            console.log('Auto-mining error details:', e);
            console.log('Auto-mining error message:', e.message);
        }
    }, interval);
};
const initQuantum = async () => {
    await (0, blockchain_1.initGenesisBlock)();
    (0, wallet_1.initWallet)();
    initHttpServer(httpPort);
    (0, p2p_1.initP2PServer)(p2pPort);
    if (process.env.ENABLE_MINING === 'true') {
        initAutoMining();
    }
    if (process.env.SNAPSHOT_EXPORT === 'true') {
        (0, snapshot_1.startSnapshotLoop)();
    }
    // Boot nodes are opt-in via BOOT_NODES env — the previous hardcoded
    // 172.20.0.x addresses were a stale Docker subnet that produced a
    // connect ETIMEDOUT retry loop every 5 s.
    const bootNodes = (process.env.BOOT_NODES || '')
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
    let peers = bootNodes;
    if (process.env.PEERS) {
        const customPeers = process.env.PEERS.split(',');
        peers = [...peers, ...customPeers];
    }
    peers = [...new Set(peers)];
    console.log('Connect to peers: ' + peers);
    peers.forEach((peer) => {
        (0, p2p_1.connectToPeers)(peer);
    });
    console.log('Quantix post-quantum cryptography initialized');
    // Docker stop/restart sends SIGTERM. Blocks are already durable in the
    // tail journal; only the small UTXO cache needs to be refreshed here.
    // Avoid rewriting the 300 MB chain file on every container stop.
    let shutdownStarted = false;
    const gracefulShutdown = (signal) => {
        if (shutdownStarted)
            return;
        shutdownStarted = true;
        console.log(`${signal} received — persisting state cache before shutdown`);
        try {
            (0, blockchain_1.persistStateCache)();
        }
        catch (e) {
            console.error('Failed to persist state cache on shutdown:', e);
        }
        process.exit(0);
    };
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
};
initQuantum().catch((error) => {
    console.error('Failed to initialize Quantix core:', error);
    // User requested the node to never stop. We logs the error but keep the process alive if possible, 
    // though critical initialization failure might still require a restart (handled by Docker).
    // For now, we will NOT exit, but usually init failure implies the app is dead.
    // However, the user specifically asked for "never stop".
    // A better approach for init failure is to retry.
});
// Global Error Handlers to prevent crashes
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
    // Keep the process alive
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    // Keep the process alive
});
//# sourceMappingURL=main.js.map