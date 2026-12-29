// Deploys a program to edgenet and upgrades it, with a post-quantum ML-DSA-44 key as the
// only signer and as the program's upgrade authority.
//
// Run with: npm run build && npm run demo
import {randomBytes} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {Keypair, MlDsa44Keypair} from '@solana/web3.js';
import {
  deployProgram, ensureFunded, explorerAddress, explorerTx, programInfo, readVersion, sendV2,
  setAuthorityInstruction, upgradeProgram,
} from './src/loader.ts';

const file = (name: string) => new URL(name, import.meta.url);
const binary = (version: string) => {
  const path = file(`build/${version}.so`);
  if (!existsSync(path)) throw new Error(`build/${version}.so is missing: run "npm run build" first`);
  return readFileSync(path);
};

/** Loads the ML-DSA-44 authority from its seed file, creating it on first use. */
async function loadAuthority(): Promise<MlDsa44Keypair> {
  const seedFile = file('authority-seed.json');
  if (existsSync(seedFile)) return MlDsa44Keypair.fromSeed(Uint8Array.from(JSON.parse(readFileSync(seedFile, 'utf8'))));
  const keypair = await MlDsa44Keypair.generate();
  writeFileSync(seedFile, JSON.stringify([...keypair.seed]), {mode: 0o600});
  return keypair;
}

const step = (title: string) => console.log(`\n== ${title}`);
const v1 = binary('v1');
const v2 = binary('v2');
const tag = randomBytes(5).toString('hex'); // a fresh program address on every run

step('1. The upgrade authority: an ML-DSA-44 key');
const authority = await loadAuthority();
const address = authority.signerAddress;
await ensureFunded(address, 1);
console.log(`address      ${address.toBase58()}`);
console.log('public key   1,312 bytes, hashed into that 32-byte address');

step('2. Deploy version 1, signed only by the ML-DSA-44 key');
const deployed = await deployProgram(authority, v1, tag);
const program = deployed.program;
console.log(`uploaded     ${v1.length} bytes in ${deployed.writes} transactions of ${deployed.writeSize} bytes`);
console.log(`program      ${program.toBase58()}`);
console.log(`             ${explorerAddress(program)}`);
console.log(`deploy tx    ${explorerTx(deployed.id)}`);
let info = await programInfo(program);
console.log(`authority    ${info.authority}  (on chain, slot ${info.slot})`);
if (info.authority !== address.toBase58()) throw new Error('the on-chain authority is not the ML-DSA-44 address');
console.log(`version      ${await readVersion(program, authority, 1)}`);

step('3. An Ed25519 key tries to take the program over');
const impostor = await Keypair.generate();
try {
  // The ML-DSA-44 key only pays the fee; the impostor signs as "current authority".
  await sendV2([await setAuthorityInstruction(program, impostor.publicKey, impostor.publicKey)], [authority, impostor]);
  throw new Error('the impostor was NOT refused');
} catch (error: any) {
  if (!String(error.message).startsWith('simulation failed')) throw error;
  console.log(`refused      ${error.message}`);
}

step('4. Upgrade to version 2, signed only by the ML-DSA-44 key');
const upgraded = await upgradeProgram(authority, program, v2, `${tag}-v2`);
console.log(`uploaded     ${v2.length} bytes in ${upgraded.writes} transactions`);
console.log(`upgrade tx   ${explorerTx(upgraded.id)}  (${upgraded.size} bytes)`);
const before = info.slot;
info = await programInfo(program);
console.log(`authority    ${info.authority}  (on chain, slot ${before} -> ${info.slot})`);
const version = await readVersion(program, authority, 2);
console.log(`version      ${version}`);
if (version !== 2) throw new Error(`expected version 2 after the upgrade, got ${version}`);

console.log('\nDone: every transaction that landed was signed by the ML-DSA-44 key alone.');
process.exit(0);
