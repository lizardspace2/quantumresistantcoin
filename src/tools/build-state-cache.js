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
Object.defineProperty(exports, "__esModule", { value: true });
const fs = __importStar(require("fs"));
const string_decoder_1 = require("string_decoder");
const DATA_DIR = process.env.DATA_DIR || 'data';
const BLOCKCHAIN_FILE = DATA_DIR + '/blockchain.json';
const STATE_CACHE_FILE = DATA_DIR + '/state_cache.json';
const CHUNK_SIZE = 1024 * 1024;
const utxoKey = (txOutId, txOutIndex) => txOutId + ':' + txOutIndex;
const scanBlocks = (onBlock) => {
    const fd = fs.openSync(BLOCKCHAIN_FILE, 'r');
    const decoder = new string_decoder_1.StringDecoder('utf8');
    const buffer = Buffer.alloc(CHUNK_SIZE);
    let collecting = false;
    let inString = false;
    let escaped = false;
    let depth = 0;
    let objectText = '';
    let count = 0;
    const scanText = (text) => {
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (!collecting) {
                if (ch === '{') {
                    collecting = true;
                    depth = 1;
                    inString = false;
                    escaped = false;
                    objectText = ch;
                }
                continue;
            }
            objectText += ch;
            if (inString) {
                if (escaped) {
                    escaped = false;
                }
                else if (ch === '\\') {
                    escaped = true;
                }
                else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            }
            else if (ch === '{') {
                depth++;
            }
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    onBlock(JSON.parse(objectText));
                    count++;
                    objectText = '';
                    collecting = false;
                }
            }
        }
    };
    try {
        let bytesRead = 0;
        while ((bytesRead = fs.readSync(fd, buffer, 0, CHUNK_SIZE, null)) > 0) {
            scanText(decoder.write(buffer.slice(0, bytesRead)));
        }
        scanText(decoder.end());
    }
    finally {
        fs.closeSync(fd);
    }
    if (collecting || depth !== 0) {
        throw new Error('blockchain.json ended inside a block object');
    }
    return count;
};
const buildStateCache = () => {
    if (!fs.existsSync(BLOCKCHAIN_FILE)) {
        throw new Error(BLOCKCHAIN_FILE + ' not found');
    }
    const utxos = new Map();
    const internedAddresses = new Map();
    const internAddress = (address) => {
        const existing = internedAddresses.get(address);
        if (existing !== undefined)
            return existing;
        internedAddresses.set(address, address);
        return address;
    };
    let expectedIndex = 0;
    let previousHash = '';
    let latestHash = '';
    let latestIndex = -1;
    let scanned = 0;
    scanBlocks((block) => {
        scanned++;
        if (latestIndex >= 0 && block.index === latestIndex && block.hash === latestHash) {
            return;
        }
        if (block.index !== expectedIndex || block.previousHash !== previousHash) {
            throw new Error('chain link mismatch at block ' + block.index + ' — not writing a state cache');
        }
        for (const tx of block.data || []) {
            for (const txIn of tx.txIns || []) {
                utxos.delete(utxoKey(txIn.txOutId, txIn.txOutIndex));
            }
        }
        for (const tx of block.data || []) {
            (tx.txOuts || []).forEach((txOut, txOutIndex) => {
                utxos.set(utxoKey(tx.id, txOutIndex), {
                    txOutId: tx.id,
                    txOutIndex,
                    address: internAddress(txOut.address),
                    amount: txOut.amount
                });
            });
        }
        expectedIndex++;
        previousHash = block.hash;
        latestHash = block.hash;
        latestIndex = block.index;
        if (latestIndex > 0 && latestIndex % 5000 === 0) {
            console.log('processed ' + latestIndex + ' blocks...');
        }
    });
    if (latestIndex < 0) {
        throw new Error('no blocks found');
    }
    const addrTable = [];
    const addrIndex = new Map();
    const packed = Array.from(utxos.values()).map((u) => {
        let ai = addrIndex.get(u.address);
        if (ai === undefined) {
            ai = addrTable.length;
            addrTable.push(u.address);
            addrIndex.set(u.address, ai);
        }
        return [u.txOutId, u.txOutIndex, ai, u.amount];
    });
    const tmp = STATE_CACHE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
        height: latestIndex,
        tipHash: latestHash,
        addrs: addrTable,
        utxos: packed
    }));
    fs.renameSync(tmp, STATE_CACHE_FILE);
    console.log('state cache written: height ' + latestIndex + ', utxos ' + packed.length + ', blocks scanned ' + scanned);
};
try {
    buildStateCache();
}
catch (e) {
    console.error(e.message);
    process.exit(1);
}
//# sourceMappingURL=build-state-cache.js.map