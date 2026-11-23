import WebSocket, { RawData } from 'ws';
import { Server } from 'ws';
import {
    addBlockToChain, Block, getBlockchain, getLatestBlock, handleReceivedTransaction, isValidBlockStructure,
    replaceChain, getBlockHeaders, isValidBlockHeader, getSyncStatus, getBlocks, saveBlockchain, setIsSyncing
} from './blockchain';
import { Transaction } from './transaction';
import { getTransactionPool } from './transactionPool';
import { ValidationError } from './validation_errors';

import { peerManager } from './peerManager';

const sockets: WebSocket[] = [];
const knownPeers: Set<string> = new Set();
const pendingPeers: Set<string> = new Set();
const peerHeights: Map<WebSocket, number> = new Map();

const MAX_SOCKETS = 32;

/**
 * Normalized peer identity ("host:port") — ws normalizes socket.url to
 * include a trailing slash, so raw URL comparison fails and dedup breaks.
 */
const peerKey = (url: string): string => {
    try {
        return new URL(url).host;
    } catch (e) {
        return url;
    }
};

const socketPeerKey = (ws: WebSocket): string | undefined => (ws as any).__peerKey;

const remoteAddress = (ws: WebSocket): string | undefined => (ws as any)?._socket?.remoteAddress;


enum MessageType {
    QUERY_LATEST = 0,
    QUERY_ALL = 1,
    RESPONSE_BLOCKCHAIN = 2,
    QUERY_TRANSACTION_POOL = 3,
    RESPONSE_TRANSACTION_POOL = 4,
    QUERY_HEADERS = 5,
    RESPONSE_HEADERS = 6,
    QUERY_BLOCK_DATA = 7,
    RESPONSE_BLOCK_DATA = 8
}

class Message {
    public type: MessageType;
    public data: any;
}

const initP2PServer = (p2pPort: number) => {
    // 64 MB payload cap (ws defaults to 100 MB) — plenty for chunked
    // block sync; raised explicitly so an unusually large message batch
    // can't silently kill peer connections.
    const server: Server = new WebSocket.Server({ port: p2pPort, maxPayload: 64 * 1024 * 1024 });
    server.on('connection', (ws: WebSocket, req: any) => {
        const ip = req.socket.remoteAddress;
        if (peerManager.isBanned(ip)) {
            console.log('Rejected connection from banned peer: ' + ip);
            ws.close();
            return;
        }
        // Reject duplicate connections: one socket per remote host is enough.
        if (sockets.find((s) => remoteAddress(s) === ip)) {
            console.log('Rejected duplicate connection from: ' + ip);
            ws.close();
            return;
        }
        // Safety cap: never let the socket table grow unbounded again.
        if (sockets.length >= MAX_SOCKETS) {
            console.log('Rejected connection, socket cap reached: ' + ip);
            ws.close();
            return;
        }
        initConnection(ws);
    });
    console.log('listening websocket p2p port on: ' + p2pPort);

    // Keep-alive/Reconnection loop
    setInterval(() => {
        knownPeers.forEach((peer) => {
            const key = peerKey(peer);
            const isConnected = sockets.find((s) => socketPeerKey(s) === key);
            if (!isConnected && !pendingPeers.has(peer)) {
                console.log('Reconnecting to peer: ' + peer);
                connectToPeers(peer);
            }
        });
    }, 5000);

    // Active Resynchronization Loop
    // Explicitly ask peers for their latest block state every 10 seconds
    setInterval(() => {
        // No longer returning early if getSyncStatus() is true, 
        // to avoid deadlocks if a sync-peer disconnects.

        const latestBlockHeld = getLatestBlock();
        const latestIndex = latestBlockHeld.index;

        // Check if we are behind any peer
        sockets.forEach(ws => {
            const peerHeight = peerHeights.get(ws) || 0;
            if (peerHeight > latestIndex) {
                console.log(`Active Sync: Local height ${latestIndex} < Peer height ${peerHeight}. Requesting blocks...`);
                setIsSyncing(true);
                write(ws, queryBlockDataMsg(latestIndex + 1, 200));
            } else {
                // Or just ping to check if they have new stuff (optional, but good for liveness)
                write(ws, queryChainLengthMsg());
            }
        });
    }, 30000);
};

const getSockets = () => sockets;

const initConnection = (ws: WebSocket) => {
    sockets.push(ws);
    initMessageHandler(ws);
    initErrorHandler(ws);
    write(ws, queryChainLengthMsg());

    setTimeout(() => {
        broadcast(queryTransactionPoolMsg());
    }, 500);
};

const JSONToObject = <T>(data: string): T => {
    try {
        return JSON.parse(data);
    } catch (e) {
        console.log(e);
        return null;
    }
};

const initMessageHandler = (ws: WebSocket) => {
    ws.on('message', (data: RawData) => {
        try {
            const text = data.toString();
            const message: Message = JSONToObject<Message>(text);
            if (message === null) {
                console.log('could not parse received JSON message: ' + text);
                return;
            }
            // console.log('Received message: %s', JSON.stringify(message));
            console.log('Received message type: ' + message.type);
            if (message.type === MessageType.QUERY_LATEST) {
                write(ws, responseLatestMsg());
            } else if (message.type === MessageType.QUERY_ALL) {
                write(ws, responseChainMsg());
            } else if (message.type === MessageType.RESPONSE_BLOCKCHAIN) {
                const receivedBlocks: Block[] = JSONToObject<Block[]>(message.data);
                if (receivedBlocks === null) {
                    console.log('invalid blocks received: %s', JSON.stringify(message.data));
                    return;
                }
                console.log('Received blockchain response. Count: ' + receivedBlocks.length);
                if (receivedBlocks.length > 0) {
                    console.log('Range: ' + receivedBlocks[0].index + ' -> ' + receivedBlocks[receivedBlocks.length - 1].index);
                }
                handleBlockchainResponse(receivedBlocks, ws);
            } else if (message.type === MessageType.QUERY_TRANSACTION_POOL) {
                write(ws, responseTransactionPoolMsg());
            } else if (message.type === MessageType.RESPONSE_TRANSACTION_POOL) {
                const receivedTransactions: Transaction[] = JSONToObject<Transaction[]>(message.data);
                if (receivedTransactions === null) {
                    console.log('invalid transaction received: %s', JSON.stringify(message.data));
                    return;
                }
                let addedToPool = 0;
                receivedTransactions.forEach((transaction: Transaction) => {
                    try {
                        handleReceivedTransaction(transaction);
                        addedToPool++;
                    } catch (e) {
                        console.log(e.message);
                    }
                });
                // Relay the pool only once per message, and only when it
                // actually changed — broadcasting per transaction caused a
                // feedback storm between peers.
                if (addedToPool > 0) {
                    broadcast(responseTransactionPoolMsg());
                }
            } else if (message.type === MessageType.QUERY_HEADERS) {
                write(ws, responseHeadersMsg());
            } else if (message.type === MessageType.RESPONSE_HEADERS) {
                const receivedHeaders: Block[] = JSONToObject<Block[]>(message.data);
                if (receivedHeaders === null) {
                    console.log('invalid headers received: %s', JSON.stringify(message.data));
                    return;
                }
                handleBinHeadersResponse(receivedHeaders, ws);
            } else if (message.type === MessageType.QUERY_BLOCK_DATA) {
                const { fromIndex, limit } = message.data || { fromIndex: 0, limit: 1 };
                const blocks = getBlocks(fromIndex, fromIndex + limit);
                console.log(`Serving blocks ${fromIndex} to ${fromIndex + limit} (found: ${blocks.length})`);
                write(ws, responseBlockDataMsg(blocks));
            } else if (message.type === MessageType.RESPONSE_BLOCK_DATA) {
                const receivedBlocks: Block[] = JSONToObject<Block[]>(message.data);
                if (receivedBlocks === null) {
                    console.log('invalid block data received');
                    return;
                }
                handleBlockDataResponse(receivedBlocks, ws);
            }
        } catch (e) {
            console.log(e);
        }
    });
};

const getPeerInfo = () => {
    return sockets.map(s => ({
        url: (s as any).url || (s as any)._socket.remoteAddress + ':' + (s as any)._socket.remotePort,
        height: peerHeights.get(s) || 0
    }));
};

const write = (ws: WebSocket, message: Message): void => {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(message));
    }
};
const broadcast = (message: Message): void => sockets.forEach((socket) => write(socket, message));

const queryChainLengthMsg = (): Message => ({ 'type': MessageType.QUERY_LATEST, 'data': null });

const queryAllMsg = (): Message => ({
    'type': MessageType.QUERY_ALL,
    'data': null
});

const queryBlockDataMsg = (fromIndex: number, limit: number): Message => ({
    'type': MessageType.QUERY_BLOCK_DATA,
    'data': { fromIndex, limit }
});

const responseChainMsg = (): Message => {
    const blockchain = getBlockchain();
    // Low RAM: If the blockchain is too long, don't send the full thing at once
    // Peer should use chunked sync (QUERY_BLOCK_DATA) instead.
    if (blockchain.length > 50) {
        console.log(`P2P: Chain too long (${blockchain.length}). Sending only latest 50 blocks.`);
        return {
            'type': MessageType.RESPONSE_BLOCKCHAIN,
            'data': JSON.stringify(blockchain.slice(blockchain.length - 50))
        };
    }
    return {
        'type': MessageType.RESPONSE_BLOCKCHAIN, 
        'data': JSON.stringify(blockchain)
    };
};

const responseLatestMsg = (): Message => ({
    'type': MessageType.RESPONSE_BLOCKCHAIN,
    'data': JSON.stringify([getLatestBlock()])
});

const responseBlockDataMsg = (blocks: Block[]): Message => ({
    'type': MessageType.RESPONSE_BLOCK_DATA,
    'data': JSON.stringify(blocks)
});

const queryTransactionPoolMsg = (): Message => ({
    'type': MessageType.QUERY_TRANSACTION_POOL,
    'data': null
});

const responseTransactionPoolMsg = (): Message => ({
    'type': MessageType.RESPONSE_TRANSACTION_POOL,
    'data': JSON.stringify(getTransactionPool())
});

const queryHeadersMsg = (): Message => ({
    'type': MessageType.QUERY_HEADERS,
    'data': null
});

const responseHeadersMsg = (): Message => {
    // The consumer only reads the LAST header's index (peer height), so
    // sending the whole header set is wasted bandwidth — with Dilithium
    // signatures it exceeds ws maxPayload (>100 MB) and fresh nodes can
    // never finish their first sync. Send the tail only.
    const blockchain = getBlockchain();
    return {
        'type': MessageType.RESPONSE_HEADERS,
        'data': JSON.stringify(getBlockHeaders(Math.max(0, blockchain.length - 50), blockchain.length))
    };
};

const initErrorHandler = (ws: WebSocket) => {
    const closeConnection = (myWs: WebSocket) => {
        console.log('connection failed to peer: ' + myWs.url);
        sockets.splice(sockets.indexOf(myWs), 1);
    };
    ws.on('close', () => closeConnection(ws));
    ws.on('error', () => closeConnection(ws));
};

const closeConnection = (myWs: WebSocket) => {
    console.log('connection failed to peer: ' + (myWs as any).url);
    sockets.splice(sockets.indexOf(myWs), 1);
    peerHeights.delete(myWs);
};

const banPeer = (ws: WebSocket, reason: string) => {
    const ip = (ws as any)._socket.remoteAddress;
    console.log(`Banning peer ${ip} for: ${reason}`);
    peerManager.banPeer(ip);
    ws.close();
};

const punishPeer = (ws: WebSocket, penaltyType: 'BLOCK' | 'TX' | 'SPAM') => {
    const ip = (ws as any)._socket.remoteAddress;
    if (penaltyType === 'BLOCK') peerManager.punishInvalidBlock(ip);
    else if (penaltyType === 'TX') peerManager.punishInvalidTransaction(ip);
    else if (penaltyType === 'SPAM') peerManager.punishSpam(ip);

    if (peerManager.isBanned(ip)) {
        ws.close();
    }
};

const handleBlockDataResponse = async (receivedBlocks: Block[], ws: WebSocket) => {
    if (receivedBlocks.length === 0) {
        console.log('Received block data size of 0. Peer might be at same height or has different chain.');
        return;
    }
    
    // Sort just in case
    receivedBlocks.sort((a, b) => a.index - b.index);
    
    console.log(`Received chunk of ${receivedBlocks.length} blocks. Range: ${receivedBlocks[0].index} to ${receivedBlocks[receivedBlocks.length - 1].index}. Processing...`);

    let blocksAdded = 0;
    for (const block of receivedBlocks) {
        const latestBlockHeld = getLatestBlock();
        if (block.index === latestBlockHeld.index + 1) {
            if (latestBlockHeld.hash === block.previousHash) {
                // Happy path: Append
                try {
                    if (await addBlockToChain(block)) {
                        blocksAdded++;
                    } else {
                        console.log(`Failed to add block ${block.index} to chain (validation failed)`);
                        break; // Stop processing this chunk if a block fails
                    }
                } catch (e) {
                    console.log(`Error adding block ${block.index}: ${e.message}`);
                    punishPeer(ws, 'BLOCK');
                    return;
                }
            } else {
                console.log(`Block ${block.index} previous hash mismatch. Wanted ${latestBlockHeld.hash}, got ${block.previousHash}`);
                return;
            }
        } else if (block.index > latestBlockHeld.index + 1) {
            console.log(`Received block ${block.index} but we are at ${latestBlockHeld.index}. Gap detected.`);
            break;
        } else {
            // Already have it
            // console.log(`Ignored block ${block.index} (already have ${latestBlockHeld.index})`);
        }
    }

    console.log(`Processed chunk: ${blocksAdded} blocks added.`);

    // After processing chunk, check if we need more
    const latestHeight = getLatestBlock().index;
    const peerHeight = peerHeights.get(ws) || 0;

    if (latestHeight < peerHeight) {
        // If we didn't add any blocks but we are behind, and there was no error, we might be stuck.
        if (blocksAdded === 0 && receivedBlocks.length > 0) {
            console.log(`WARNING: No blocks were added from a chunk of ${receivedBlocks.length}. Potential sync stalemate at height ${latestHeight}.`);
            // To avoid rapid-fire requests when stuck, we could add a delay or stop here.
            // For now, we will try again after a short delay.
            return;
        }

        console.log(`Sync continued: ${latestHeight} / ${peerHeight}. Requesting next chunk...`);
        const nextChunkSize = 200; // Increased chunk size for faster sync
        setIsSyncing(true);
        write(ws, queryBlockDataMsg(latestHeight + 1, nextChunkSize));
    } else {
        console.log(`Sync finished or caught up with peer at height ${latestHeight}.`);
        await saveBlockchain(true);
        setIsSyncing(false);
    }
};

const handleBlockchainResponse = async (receivedBlocks: Block[], ws: WebSocket) => {
    if (receivedBlocks.length === 0) {
        console.log('received block chain size of 0');
        return;
    }
    const latestBlockReceived: Block = receivedBlocks[receivedBlocks.length - 1];
    peerHeights.set(ws, latestBlockReceived.index);
    if (!isValidBlockStructure(latestBlockReceived)) {
        console.log('block structuture not valid');
        return;
    }
    const latestBlockHeld: Block = getLatestBlock();
    if (latestBlockReceived.index > latestBlockHeld.index) {
        console.log('blockchain possibly behind. We got: '
            + latestBlockHeld.index + ' Peer got: ' + latestBlockReceived.index);
        if (latestBlockHeld.hash === latestBlockReceived.previousHash) {
            try {
                if (await addBlockToChain(latestBlockReceived)) {
                    broadcast(responseLatestMsg());
                }
            } catch (e) {
                if (e instanceof ValidationError && e.shouldBan) {
                    banPeer(ws, e.message);
                    return;
                }
                punishPeer(ws, 'BLOCK');
                console.log('Error adding block: ' + e.message);
            }
        } else if (receivedBlocks.length === 1) {
            console.log('We have to query the chain from our peer');
            // If we received a single block that is ahead but doesn't link, we need to sync from our current height + 1
            setIsSyncing(true);
            write(ws, queryBlockDataMsg(latestBlockHeld.index + 1, 50));
        } else {
            console.log('Received blockchain is longer than current blockchain');
            // If we get here, it means we got a full chain response or a chunk that didn't match partial logic. 
            // Trust our batch logic for sync. If the peer sends us a full chain, we might want to ignore it 
            // if we are using batch sync, OR we can try to replace if valid (but replaceChain is heavy).
            // Better to trigger batch sync.
            setIsSyncing(true);
            write(ws, queryBlockDataMsg(latestBlockHeld.index + 1, 50));
        }
    } else {
        // console.log('received blockchain is not longer than received blockchain. Do nothing');
    }
};

const handleBinHeadersResponse = async (receivedHeaders: Block[], ws: WebSocket) => {

    if (receivedHeaders.length === 0) {
        console.log('received headers size of 0');
        return;
    }
    console.log('Received headers. Count: ' + receivedHeaders.length);
    const latestHeader = receivedHeaders[receivedHeaders.length - 1];
    const latestHeldBlock = getLatestBlock();

    // Update peer height knowledge
    peerHeights.set(ws, latestHeader.index);

    // Get current height after potential block additions from other peers
    const currentHeight = getLatestBlock().index;

    if (latestHeader.index > currentHeight) {
        // If the peer's latest header is greater than our current height, we might be behind.
        // We use `currentHeight` here to ensure we're always comparing against the most up-to-date chain height.
        console.log(`Peer has better chain (height ${latestHeader.index}). Starting batch sync from ${currentHeight + 1}`);
        setIsSyncing(true);
        write(ws, queryBlockDataMsg(currentHeight + 1, 200));
    }
};

const broadcastLatest = (): void => {
    broadcast(responseLatestMsg());
};

const connectToPeers = (newPeer: string): void => {
    // Avoid duplicate outbound connections — compare normalized host:port
    // because ws.url gets normalized (trailing slash) by the ws library.
    const key = peerKey(newPeer);
    if (getSockets().find((s) => socketPeerKey(s) === key)) {
        return;
    }

    knownPeers.add(newPeer);

    if (pendingPeers.has(newPeer)) {
        console.log('Peer connect already pending: ' + newPeer);
        return;
    }
    console.log('Attempting connection to peer: ' + newPeer);
    pendingPeers.add(newPeer);

    const ws: WebSocket = new WebSocket(newPeer, { maxPayload: 64 * 1024 * 1024 });
    (ws as any).__peerKey = key;
    ws.on('open', () => {
        console.log('Connect to peer success: ' + newPeer);
        pendingPeers.delete(newPeer);
        initConnection(ws);
        write(ws, queryHeadersMsg());
    });
    ws.on('error', (err) => {
        console.log('Connection failed to ' + newPeer + ' Error: ' + err.message);
        pendingPeers.delete(newPeer);
    });
    ws.on('close', () => {
        pendingPeers.delete(newPeer);
    });
};

const broadCastTransactionPool = () => {
    broadcast(responseTransactionPoolMsg());
};

export { connectToPeers, broadcastLatest, broadCastTransactionPool, initP2PServer, getSockets, getPeerInfo };
