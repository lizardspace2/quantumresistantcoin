import * as crypto from 'crypto';
import { Transaction } from './transaction';

const getMerkleRoot = (transactions: Transaction[]): string => {
    const count = transactions.length;
    if (count === 0) {
        return '';
    }
    const previousTreeLayer: string[] = transactions.map((t) => t.id);
    const treeLayer: string[] = previousTreeLayer;

    return getMerkleRootRecursive(treeLayer);
};

const getMerkleRootRecursive = (layer: string[]): string => {
    if (layer.length === 1) {
        return layer[0];
    }
    const newLayer: string[] = [];
    for (let i = 0; i < layer.length; i += 2) {
        const left = layer[i];
        const right = (i + 1 < layer.length) ? layer[i + 1] : left;
        const hash = crypto.createHash('sha256').update(left + right, 'utf8').digest('hex');
        newLayer.push(hash);
    }
    return getMerkleRootRecursive(newLayer);
};

export { getMerkleRoot };
