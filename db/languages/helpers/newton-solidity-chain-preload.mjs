// Loaded by Node before a chain script of judge0 language 3012. Gives the script ethers, provider, three funded wallets, artifact(), test() and assert.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// ethers is installed with npm install -g. The sandbox does not get NODE_PATH, so it is loaded from the folder next to the node binary.
const { ethers } = createRequire(path.join(path.dirname(process.execPath), '../lib/'))('ethers');
const chain = JSON.parse(fs.readFileSync(process.env.CHAIN_CONFIG, 'utf8'));
// cacheTimeout -1: ethers otherwise repeats the last answer for 250 ms, so a balance read before and after a transaction would look unchanged.
const provider = new ethers.JsonRpcProvider(process.env.ETH_RPC_URL, undefined, { staticNetwork: true, pollingInterval: 20, cacheTimeout: -1, batchMaxCount: 1 });
const [deployer, alice, bob] = chain.private_keys.slice(0, 3).map(key => new ethers.Wallet(key, provider));

const artifact = name => {
  const built = JSON.parse(fs.readFileSync(`out/Solution.sol/${name}.json`, 'utf8'));
  return { abi: built.abi, bytecode: built.bytecode.object };
};

const text = value => String(value).replace(/\s+/g, ' ').slice(0, 300);
const tests = [];
const test = (name, body) => {
  tests.push({ name, body });
};

// Tests run one after another once the script's own top-level code has finished, so two tests never send from one wallet at the same time.
process.once('beforeExit', async () => {
  for (const { name, body } of tests) {
    let line = `PASS ${text(name)}`;
    try {
      await body();
    } catch (error) {
      line = `FAIL ${text(name)}: ${text(error?.shortMessage || error?.message || error)}`;
    }
    fs.appendFileSync(process.env.CHAIN_CHECKS, `${line}\n`);
  }
  provider.destroy();
});

Object.assign(globalThis, { ethers, provider, deployer, alice, bob, artifact, test, assert });
