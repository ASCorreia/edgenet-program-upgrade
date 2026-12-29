// Deploying and upgrading a program through the upgradeable BPF loader with v2 transactions
// (SIMD-0759), so that every signature can come from an ML-DSA-44 key.
//
// The Solana CLI cannot currently sign with ML-DSA-44, so the loader's instructions are built here by
// hand. Needs the experimental build of web3.js (`@solana/web3.js@experimental`).
import {
  Connection,
  type Keypair,
  type MlDsa44Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionV2,
} from '@solana/web3.js';

/** Either kind of signer: an Ed25519 `Keypair` or an ML-DSA-44 keypair. */
export type AnySigner = Keypair | MlDsa44Keypair;

export const RPC_URL = process.env.RPC_URL ?? 'https://edgenet.solana.com';
export const connection = new Connection(RPC_URL, 'confirmed');

export const LOADER_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const RENT_SYSVAR = new PublicKey('SysvarRent111111111111111111111111111111111');
const CLOCK_SYSVAR = new PublicKey('SysvarC1ock11111111111111111111111111111111');

// Sizes of the loader's account headers.
const BUFFER_HEADER = 37;
const PROGRAM_ACCOUNT_SIZE = 36;
const PROGRAM_DATA_HEADER = 45;

// The loader refuses instructions with more than 1,232 bytes of data (the old packet size),
// even inside an 8,192-byte v2 transaction. A write carries 16 bytes of header.
const WRITE_CHUNK = 1200;

const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const u64 = (value: number | bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({pubkey, isSigner, isWritable});
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Address of either kind of keypair. */
export const addressOf = (keypair: AnySigner): PublicKey =>
  'signerAddress' in keypair ? keypair.signerAddress : keypair.publicKey;

export const explorerTx = (id: string) => `https://explorer.solana.com/tx/${id}?cluster=edgenet`;
export const explorerAddress = (address: PublicKey) => `https://explorer.solana.com/address/${address.toBase58()}?cluster=edgenet`;

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function rpc<T = any>(method: string, params: unknown[] = []): Promise<T> {
  const response = await fetch(RPC_URL, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
  });
  const {result, error} = await response.json();
  if (error) throw new Error(`${method}: ${error.message}`);
  return result;
}

/** Builds a v2 transaction, estimates its resource limits by simulation and signs it. */
async function buildV2(instructions: TransactionInstruction[], signers: AnySigner[]) {
  const {blockhash, lastValidBlockHeight} = await connection.getLatestBlockhash();
  const transaction = new TransactionV2({feePayer: addressOf(signers[0]), recentBlockhash: blockhash}).add(...instructions);
  try {
    // A v2 message carries its own resource limits, and unset limits mean zero.
    await transaction.estimateAndSetResourceLimits(connection);
  } catch (error: any) {
    throw new Error(`simulation failed: ${error.cause?.message ?? error.message}`, {cause: error});
  }
  await transaction.sign(...signers);
  return {transaction, blockhash, lastValidBlockHeight};
}

/**
 * Sends a v2 transaction and waits for confirmation. Signers may be Ed25519 or ML-DSA-44
 * keypairs, in any mix. The first signer pays the fee.
 */
export async function sendV2(instructions: TransactionInstruction[], signers: AnySigner[]): Promise<{id: string; size: number}> {
  const {transaction, blockhash, lastValidBlockHeight} = await buildV2(instructions, signers);
  const id = await connection.sendTransaction(transaction);
  const {value} = await connection.confirmTransaction({signature: id, blockhash, lastValidBlockHeight});
  if (value.err) throw new Error(`transaction ${id} failed: ${JSON.stringify(value.err)}`);
  return {id, size: transaction.serialize().length};
}

/** Airdrops test SOL when the balance is below `minimumSol`. */
export async function ensureFunded(address: PublicKey, minimumSol: number): Promise<void> {
  const minimum = BigInt(minimumSol * 1e9);
  const balance = async () => BigInt(await connection.getBalance(address));
  if ((await balance()) >= minimum) return;
  await rpc('requestAirdrop', [address.toBase58(), 2_000_000_000]);
  for (let i = 0; i < 80; i++) {
    if ((await balance()) >= minimum) return;
    await sleep(500);
  }
  throw new Error(`airdrop to ${address.toBase58()} did not arrive`);
}

// ---------------------------------------------------------------------------
// Loader instructions
// ---------------------------------------------------------------------------

/** The account that holds a program's code and its upgrade authority. */
export async function programDataAddress(program: PublicKey): Promise<PublicKey> {
  const [address] = await PublicKey.findProgramAddress([program.toBytes()], LOADER_ID);
  return address;
}

/**
 * Creates an account owned by the loader at an address derived from `base` and a text seed.
 * A new account normally needs its own Ed25519 keypair to co-sign; deriving the address
 * this way means the base key's signature is the only one needed.
 */
async function createLoaderAccount(base: PublicKey, seed: string, space: number) {
  const address = await PublicKey.createWithSeed(base, seed, LOADER_ID);
  const instruction = SystemProgram.createAccountWithSeed({
    fromPubkey: base,
    basePubkey: base,
    seed,
    newAccountPubkey: address,
    lamports: await connection.getMinimumBalanceForRentExemption(space),
    space,
    programId: LOADER_ID,
  });
  return {address, instruction};
}

/** SetAuthority: hands the upgrade authority to `newAuthority`. Signer: the current authority. */
export async function setAuthorityInstruction(program: PublicKey, current: PublicKey, newAuthority: PublicKey) {
  return new TransactionInstruction({
    programId: LOADER_ID,
    keys: [meta(await programDataAddress(program), false, true), meta(current, true, false), meta(newAuthority, false, false)],
    data: u32(4),
  });
}

/**
 * Uploads a program binary into a new buffer account owned by `authority`.
 * Every transaction is signed by `authority` alone.
 */
async function uploadBuffer(authority: AnySigner, binary: Uint8Array, tag: string) {
  const owner = addressOf(authority);
  const {address: buffer, instruction: create} = await createLoaderAccount(owner, `buffer-${tag}`, BUFFER_HEADER + binary.length);

  // InitializeBuffer: records `owner` as the buffer's authority.
  const initialize = new TransactionInstruction({
    programId: LOADER_ID,
    keys: [meta(buffer, false, true), meta(owner, false, false)],
    data: u32(0),
  });
  await sendV2([create, initialize], [authority]);

  // Write: the buffer authority signs each chunk.
  let writes = 0;
  let size = 0;
  for (let offset = 0; offset < binary.length; offset += WRITE_CHUNK) {
    const chunk = binary.subarray(offset, offset + WRITE_CHUNK);
    ({size} = await sendV2(
      [
        new TransactionInstruction({
          programId: LOADER_ID,
          keys: [meta(buffer, false, true), meta(owner, true, false)],
          data: Buffer.concat([u32(1), u32(offset), u64(chunk.length), chunk]),
        }),
      ],
      [authority],
    ));
    writes++;
  }
  return {buffer, writes, writeSize: size};
}

/**
 * Deploys a new program. `authority` pays, owns the buffer, and becomes the upgrade
 * authority; it is the only signer of every transaction.
 */
export async function deployProgram(authority: AnySigner, binary: Uint8Array, tag: string) {
  const owner = addressOf(authority);
  const {buffer, writes, writeSize} = await uploadBuffer(authority, binary, tag);
  const {address: program, instruction: create} = await createLoaderAccount(owner, `program-${tag}`, PROGRAM_ACCOUNT_SIZE);

  // DeployWithMaxDataLen: moves the buffer's contents into a new program-data account.
  const deploy = new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      meta(owner, true, true), // payer
      meta(await programDataAddress(program), false, true),
      meta(program, false, true),
      meta(buffer, false, true),
      meta(RENT_SYSVAR, false, false),
      meta(CLOCK_SYSVAR, false, false),
      meta(SystemProgram.programId, false, false),
      meta(owner, true, false), // upgrade authority
    ],
    data: Buffer.concat([u32(2), u64(binary.length)]),
  });
  const sent = await sendV2([create, deploy], [authority]);
  return {program, writes, writeSize, ...sent};
}

/** Upgrades a program. `authority` must be its upgrade authority and is the only signer. */
export async function upgradeProgram(authority: AnySigner, program: PublicKey, binary: Uint8Array, tag: string) {
  const owner = addressOf(authority);
  const {buffer, writes, writeSize} = await uploadBuffer(authority, binary, tag);

  // Upgrade: replaces the program's code with the buffer's contents.
  const upgrade = new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      meta(await programDataAddress(program), false, true),
      meta(program, false, true),
      meta(buffer, false, true),
      meta(owner, false, true), // receives the buffer's rent
      meta(RENT_SYSVAR, false, false),
      meta(CLOCK_SYSVAR, false, false),
      meta(owner, true, false), // upgrade authority
    ],
    data: u32(3),
  });
  const sent = await sendV2([upgrade], [authority]);
  return {writes, writeSize, ...sent};
}

// ---------------------------------------------------------------------------
// Reading state
// ---------------------------------------------------------------------------

/** The upgrade authority and last deploy slot recorded on chain for a program. */
export async function programInfo(program: PublicKey): Promise<{authority: string | null; slot: bigint; codeSize: number}> {
  const account = await connection.getAccountInfo(await programDataAddress(program));
  if (!account) throw new Error(`program ${program.toBase58()} has no program-data account`);
  const data = Uint8Array.from(account.data);
  // Layout: u32 tag, u64 slot, Option<Pubkey> authority, then the code.
  return {
    slot: new DataView(data.buffer).getBigUint64(4, true),
    authority: data[12] === 1 ? new PublicKey(data.slice(13, 45)).toBase58() : null,
    codeSize: data.length - PROGRAM_DATA_HEADER,
  };
}

/**
 * Calls the program in a simulated transaction and returns the version it reports as
 * return data. A program upgrade takes effect one slot after it lands, so this retries
 * until the expected version shows up.
 */
export async function readVersion(program: PublicKey, payer: AnySigner, expected?: number): Promise<number> {
  const call = new TransactionInstruction({programId: program, keys: [], data: Buffer.alloc(0)});
  let version = -1;
  for (let attempt = 0; attempt < 20; attempt++) {
    const {transaction} = await buildV2([call], [payer]);
    const wire = Buffer.from(transaction.serialize()).toString('base64');
    const {value} = await rpc('simulateTransaction', [wire, {encoding: 'base64', sigVerify: true}]);
    if (value.err) throw new Error(`calling the program failed: ${JSON.stringify(value.err)}`);
    if (!value.returnData) throw new Error('the simulation returned no return data');
    version = Buffer.from(value.returnData.data[0], 'base64')[0];
    if (expected === undefined || version === expected) return version;
    await sleep(500);
  }
  return version;
}
