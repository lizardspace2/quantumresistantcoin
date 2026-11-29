// import * as _ from 'lodash';
import { UnspentTxOut, Transaction, TxIn, TxOut } from './transaction';
import * as crypto from 'crypto';

const calculateStateRoot = (unspentTxOuts: UnspentTxOut[]): string => {
    // Native crypto hashing fed incrementally — same byte sequence as the old
    // CryptoJS.SHA256(giantString) but ~30x faster on multi-MB UTXO sets and
    // without materializing a 150MB+ string. Digest output is identical, so
    // stored stateRoots remain verifiable.
    const hash = crypto.createHash('sha256');
    if (unspentTxOuts.length === 0) {
        return hash.digest('hex');
    }

    // Sort by txOutId then txOutIndex to ensure consistent hash
    const sortedUTXOs = [...unspentTxOuts].sort((a, b) => {
        if (a.txOutId < b.txOutId) return -1;
        if (a.txOutId > b.txOutId) return 1;
        if (a.txOutIndex < b.txOutIndex) return -1;
        if (a.txOutIndex > b.txOutIndex) return 1;
        return 0;
    });

    for (let i = 0; i < sortedUTXOs.length; i++) {
        const u = sortedUTXOs[i];
        hash.update(u.txOutId);
        hash.update(String(u.txOutIndex));
        hash.update(u.address);
        hash.update(String(u.amount));
    }

    return hash.digest('hex');
};

export class State {
    private unspentTxOuts: UnspentTxOut[];

    constructor(initialUnspentTxOuts: UnspentTxOut[] = []) {
        this.unspentTxOuts = initialUnspentTxOuts;
    }

    public getUnspentTxOuts(): UnspentTxOut[] {
        return this.unspentTxOuts;
    }

    public setUnspentTxOuts(newUnspentTxOuts: UnspentTxOut[]) {
        this.unspentTxOuts = newUnspentTxOuts;
    }

    public getRoot(): string {
        return calculateStateRoot(this.unspentTxOuts);
    }

    public isValidTxIn(txIn: TxIn): boolean {
        const referencedUTxOut = this.unspentTxOuts.find((uTxO) => uTxO.txOutId === txIn.txOutId && uTxO.txOutIndex === txIn.txOutIndex);
        return referencedUTxOut !== undefined;
    }

    public getTxInAmount(txIn: TxIn): number {
        const referencedUTxOut = this.unspentTxOuts.find((uTxO) => uTxO.txOutId === txIn.txOutId && uTxO.txOutIndex === txIn.txOutIndex);
        return referencedUTxOut ? referencedUTxOut.amount : 0;
    }
}
