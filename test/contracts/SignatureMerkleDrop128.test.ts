import { MerkleTree } from 'merkletreejs';
import { personalSign } from '@metamask/eth-sig-util';
import { expect } from 'chai';
import { type Contract, type Signer, keccak256 } from 'ethers';
import { network } from 'hardhat';

const { ethers, networkHelpers } = await network.create();
const { loadFixture } = networkHelpers;

function keccak128 (input: Buffer | string): Buffer {
    return Buffer.from(keccak256(input).slice(2, 34), 'hex');
}

interface AccountWithDropValue {
    account: Signer;
    amount: number;
}

describe('SignatureMerkleDrop128', function () {
    async function deployContractsFixture () {
        const [owner, alice, bob, carol, dan] = await ethers.getSigners();
        const token = await ethers.deployContract('TokenMock', ['1INCH Token', '1INCH']) as unknown as Contract;

        await Promise.all([alice, bob, carol, dan].map(w => token.mint(w, 1n)));

        const accountWithDropValues: AccountWithDropValue[] = [
            { account: owner, amount: 1 },
            { account: alice, amount: 1 },
            { account: bob, amount: 1 },
            { account: carol, amount: 1 },
            { account: dan, amount: 1 },
        ];

        const elements = await Promise.all(accountWithDropValues.map(async (w) => {
            const address = await w.account.getAddress();
            return '0x' + address.slice(2) + BigInt(w.amount).toString(16).padStart(64, '0');
        }));
        const hashedElements = elements.map((elem) => MerkleTree.bufferToHex(keccak128(elem)));
        const tree = new MerkleTree(elements, keccak128, { hashLeaves: true, sort: true });
        const root = tree.getHexRoot();
        const leaves = tree.getHexLeaves();
        const proofs = leaves
            .map(tree.getHexProof, tree)
            .map(proof => '0x' + proof.map(p => p.slice(2)).join(''));

        const SignatureMerkleDrop128Factory = await ethers.getContractFactory('SignatureMerkleDrop128');
        const drop = await SignatureMerkleDrop128Factory.deploy(await token.getAddress(), root, tree.getDepth());
        await token.mint(await drop.getAddress(), accountWithDropValues.map(w => w.amount).reduce((a, b) => a + b, 0));

        const data = keccak256(await alice.getAddress());
        // const account = Wallet.fromPrivateKey(Buffer.from('ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', 'hex'));
        const signature = personalSign({
            privateKey: Buffer.from('ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', 'hex'),
            data,
        });

        return {
            accounts: { owner, alice, bob, carol, dan },
            contracts: { token, drop },
            others: { hashedElements, leaves, proofs, signature },
        };
    }

    it('Should enumerate items properly', async function () {
        const { contracts: { drop }, others: { hashedElements, leaves, proofs } } = await loadFixture(deployContractsFixture);
        for (let i = 0; i < proofs.length; i++) {
            const index = leaves.indexOf(hashedElements[i]);
            const result = await drop.verify(proofs[index], leaves[index]);
            expect(result.valid).to.be.true;
            expect(result.index).to.be.equal(BigInt(index));
        }
    });

    it('Should transfer money to another wallet', async function () {
        const { accounts: { alice }, contracts: { drop }, others: { hashedElements, leaves, proofs, signature } } = await loadFixture(deployContractsFixture);
        await drop.claim(alice, 1, proofs[leaves.indexOf(hashedElements[0])], signature);
    });

    it('Should transfer money to another wallet with extra value', async function () {
        const { accounts: { alice }, contracts: { drop }, others: { hashedElements, leaves, proofs, signature } } = await loadFixture(deployContractsFixture);
        const txn = await drop.claim(alice, 1, proofs[leaves.indexOf(hashedElements[0])], signature, { value: 10 });
        await expect(txn).to.changeEtherBalance(ethers, alice, 10);
    });

    it('Should disallow invalid proof', async function () {
        const { accounts: { alice }, contracts: { drop }, others: { signature } } = await loadFixture(deployContractsFixture);
        await expect(
            drop.claim(alice, 1, '0x', signature),
        ).to.be.revertedWithCustomError(drop, 'InvalidProof');
    });

    it('Should disallow invalid receiver', async function () {
        const { accounts: { bob }, contracts: { drop }, others: { hashedElements, leaves, proofs, signature } } = await loadFixture(deployContractsFixture);
        await expect(
            drop.claim(bob, 1, proofs[leaves.indexOf(hashedElements[0])], signature),
        ).to.be.revertedWithCustomError(drop, 'InvalidProof');
    });

    it('Should disallow double claim', async function () {
        const { accounts: { alice }, contracts: { drop }, others: { hashedElements, leaves, proofs, signature } } = await loadFixture(deployContractsFixture);
        const fn = () => drop.claim(alice, 1, proofs[leaves.indexOf(hashedElements[0])], signature);
        await fn();
        await expect(fn()).to.be.revertedWithCustomError(drop, 'DropAlreadyClaimed');
    });

    async function makeReplayDrop (issuedDoubleIndex: boolean) {
        const [relayer, receiverA, receiverB, stranger] = await ethers.getSigners();
        const accounts = ['11', '22', '33', '44'].map(byte => new ethers.Wallet('0x' + byte.repeat(32)));
        const amounts = [1n, 1n, 1n, 1n];
        let tree: MerkleTree | undefined;
        let leaves: string[] = [];
        let leafA = '';
        let leafB = '';
        let indexI = -1;
        let indexB = -1;
        let bAccount = -1;
        let proofI = '';

        const calculatedIndex = (leaf: string, proof: string[]): number => {
            let current = Buffer.from(leaf.slice(2), 'hex');
            let index = 0;
            proof.forEach((sibling, level) => {
                const node = Buffer.from(sibling.slice(2), 'hex');
                if (Buffer.compare(current, node) >= 0) index |= 1 << level;
                current = keccak128(Buffer.concat(Buffer.compare(current, node) < 0 ? [current, node] : [node, current]));
            });
            return index;
        };

        // The last proof byte must be 0x00 so calldata padding preserves the hash.
        // Vary a genuine leaf until A has the desired index and proof suffix.
        for (let candidate = 2; candidate < 20000; candidate++) {
            amounts[3] = BigInt(candidate);
            const elements = accounts.map((account, i) =>
                account.address + amounts[i].toString(16).padStart(64, '0'));
            tree = new MerkleTree(elements, keccak128, { hashLeaves: true, sort: true });
            leaves = tree.getHexLeaves();
            leafA = MerkleTree.bufferToHex(keccak128(elements[0]));
            const proof = tree.getHexProof(leafA);
            indexI = calculatedIndex(leafA, proof);
            indexB = 2 * indexI;
            if (issuedDoubleIndex ? indexI !== 1 : indexI !== 2) continue;
            proofI = '0x' + proof.map(node => node.slice(2)).join('');
            if (!proofI.endsWith('00')) continue;
            if (issuedDoubleIndex) {
                leafB = leaves.find(leaf => calculatedIndex(leaf, tree!.getHexProof(leaf)) === indexB) || '';
                bAccount = elements.findIndex(element => MerkleTree.bufferToHex(keccak128(element)) === leafB);
                if (bAccount < 0) continue;
                if (amounts[bAccount] !== 1n) continue;
            }
            break;
        }

        expect(proofI.endsWith('00'), 'find a real proof with a zero final byte').to.be.true;
        const token = await ethers.deployContract('TokenMock', ['1INCH Token', '1INCH']) as unknown as Contract;
        const drop = await ethers.deployContract('SignatureMerkleDrop128', [await token.getAddress(), tree!.getHexRoot(), tree!.getDepth()]) as unknown as Contract;
        await token.mint(await drop.getAddress(), amounts.reduce((sum, amount) => sum + amount, 0n));
        const signatureFor = (account: number, receiver: string) => personalSign({
            privateKey: Buffer.from(accounts[account].privateKey.slice(2), 'hex'),
            data: keccak256(receiver),
        });
        const strippedProofI = proofI.slice(0, -2);

        return { accounts, amounts, token, drop, leaves, leafA, leafB, bAccount, tree: tree!, indexI, indexB, proofI, strippedProofI,
            relayer, receiverA, receiverB, stranger, signatureFor };
    }

    it('Should reject proof with stripped trailing zero byte when slot 2I is issued', async function () {
        const { amounts, token, drop, leafA, leafB, bAccount, tree, indexI, indexB, proofI, strippedProofI,
            relayer, receiverA, receiverB, stranger, signatureFor } = await makeReplayDrop(true);
        const signatureA = signatureFor(0, receiverA.address);

        const full = await drop['verify(bytes,bytes16)'](proofI, leafA);
        const stripped = await drop['verify(bytes,bytes16)'](strippedProofI, leafA);
        expect((proofI.length - strippedProofI.length) / 2).to.equal(1);
        expect(full.valid).to.be.true;
        expect(full.index).to.equal(BigInt(indexI));
        expect(stripped.valid).to.be.false;

        await (await (drop.connect(relayer) as Contract).claim(receiverA.address, amounts[0], proofI, signatureA)).wait();
        await expect((drop.connect(stranger) as Contract).claim(receiverA.address, amounts[0], strippedProofI, signatureA))
            .to.be.revertedWithCustomError(drop, 'InvalidProof');
        expect(await drop.isClaimed(indexB)).to.be.false;

        const proofB = '0x' + tree.getHexProof(leafB).map(node => node.slice(2)).join('');
        expect((await drop['verify(bytes,bytes16)'](proofB, leafB)).index).to.equal(BigInt(indexB));
        await (await drop.claim(receiverB.address, amounts[bAccount], proofB, signatureFor(bAccount, receiverB.address))).wait();

        expect(await token.balanceOf(receiverA)).to.equal(amounts[0]);
        expect(await token.balanceOf(receiverB)).to.equal(amounts[bAccount]);
    });

    it('Should reject proof with stripped trailing zero byte when slot 2I is unissued', async function () {
        const { amounts, token, drop, leaves, leafA, indexB, proofI, strippedProofI,
            relayer, receiverA, stranger, signatureFor } = await makeReplayDrop(false);
        const signatureA = signatureFor(0, receiverA.address);
        expect(indexB).to.be.at.least(leaves.length);
        expect(indexB).to.be.at.least(2 ** Number(await drop.depth()));
        expect((await drop['verify(bytes,bytes16)'](strippedProofI, leafA)).valid).to.be.false;

        await (await (drop.connect(relayer) as Contract).claim(receiverA.address, amounts[0], proofI, signatureA)).wait();
        await expect((drop.connect(stranger) as Contract).claim(receiverA.address, amounts[0], strippedProofI, signatureA))
            .to.be.revertedWithCustomError(drop, 'InvalidProof');

        expect(await drop.isClaimed(indexB)).to.be.false;
        expect(await token.balanceOf(receiverA)).to.equal(amounts[0]);
    });

    it('Should reject proof whose last byte is moved into calldata padding', async function () {
        const { accounts: { owner, alice }, contracts: { drop }, others: { hashedElements, leaves, proofs, signature } } = await loadFixture(deployContractsFixture);
        const proof = proofs[leaves.indexOf(hashedElements[0])];
        await drop.claim(alice, 1, proof, signature);

        const calldata = ethers.getBytes(drop.interface.encodeFunctionData('claim', [await alice.getAddress(), 1, proof, signature]));
        const proofLengthPos = 4 + Number(ethers.toBigInt(calldata.slice(4 + 64, 4 + 96)));
        calldata.set(ethers.getBytes(ethers.toBeHex(ethers.dataLength(proof) - 1, 32)), proofLengthPos);

        await expect(owner.sendTransaction({ to: await drop.getAddress(), data: ethers.hexlify(calldata) }))
            .to.be.revertedWithCustomError(drop, 'InvalidProof');
    });
});
