# edgenet-program-upgrade

Deploy and upgrade a Solana program with a **post-quantum ML-DSA-44 key as its upgrade
authority**, on the experimental **edgenet** cluster.

The demo deploys a small program, shows that an Ed25519 key cannot take it over, and upgrades
it. Every transaction that lands is a v2 transaction signed by one ML-DSA-44 key (FIPS 204). No Ed25519 key signs anything that reaches a block, not even to create the program's accounts.

> Runs on edgenet, a test cluster with no real funds. Nothing here is audited.

## What the demo does

```mermaid
sequenceDiagram
    participant A as ML-DSA-44 key
    participant L as Upgradeable loader
    participant P as Program

    A->>L: create buffer, write v1 in chunks
    A->>L: DeployWithMaxDataLen
    L-->>P: program live, authority = ML-DSA-44 address
    Note over P: reports version 1
    A->>L: create buffer, write v2 in chunks
    A->>L: Upgrade
    L-->>P: code replaced
    Note over P: reports version 2
```

| Step | What happens | Signed by |
|---|---|---|
| 1 | An ML-DSA-44 key is created (or loaded from `authority-seed.json`) and funded by airdrop | - |
| 2 | Version 1 is uploaded and deployed; the on-chain upgrade authority is the ML-DSA-44 address | ML-DSA-44 |
| 3 | An Ed25519 key tries to make itself the authority | refused by the loader, in simulation |
| 4 | Version 2 is uploaded and the program is upgraded | ML-DSA-44 |

The program (`program/src/lib.rs`) only reports its version as return data, so the upgrade is
visible: it answers 1 before and 2 after.

### Output of a run

```text
== 1. The upgrade authority: an ML-DSA-44 key
address      9NeXGhoZX7Co46FxiovLzDTpD2PG3mL8uk5nCdpEzASy
public key   1,312 bytes, hashed into that 32-byte address

== 2. Deploy version 1, signed only by the ML-DSA-44 key
uploaded     17840 bytes in 15 transactions of 4942 bytes
program      C3YcEkNKDCLnAEYCwiMsdZFKKn9yY975AHPFoyzv2RNv
authority    9NeXGhoZX7Co46FxiovLzDTpD2PG3mL8uk5nCdpEzASy  (on chain, slot 2460124)
version      1

== 3. An Ed25519 key tries to take the program over
refused      simulation failed: Incorrect authority provided (instruction #1)

== 4. Upgrade to version 2, signed only by the ML-DSA-44 key
uploaded     17840 bytes in 15 transactions
authority    9NeXGhoZX7Co46FxiovLzDTpD2PG3mL8uk5nCdpEzASy  (on chain, slot 2460124 -> 2460170)
version      2
```

Transactions from that run:
[deploy](https://explorer.solana.com/tx/28f5ad4c5cf11f75ff7130ee015d269d6ac919e46445540ee6c0d7202fdb4ca5?cluster=edgenet),
[upgrade](https://explorer.solana.com/tx/c4696103261f050fc3bfb76ae9acc06379925cff4f4b4593e4aa76e4906aed14?cluster=edgenet).
The links stop working when edgenet is reset.

## Run it

Requirements: Rust with the Solana CLI 4.x (for `cargo build-sbf`) and Node.js 24 or newer,
which runs the TypeScript files directly.

```bash
npm install
npm run build
npm run demo
```

`npm run build` compiles the program twice, into `build/v1.so` and `build/v2.so`. Each run of
the demo deploys a new program at a new address and takes about a minute. It needs no keypair
file and no Solana CLI configuration: the ML-DSA-44 key is created on first run and funded by
airdrop.

## How it works

The upgradeable loader has no ML-DSA code. It checks that the authority account is flagged as
a signer, as it does for an Ed25519 key. With SIMD-0759 the validator sets that flag after
verifying the ML-DSA-44 signature carried in the transaction, so the loader works unchanged.

Three things needed care, all in `src/loader.ts`:

- **No tooling.** `solana program deploy` signs with Ed25519 keypair files only, so the
  loader's instructions (`InitializeBuffer`, `Write`, `DeployWithMaxDataLen`, `Upgrade`,
  `SetAuthority`) are built by hand.
- **Accounts without their own keypair.** A new program or buffer account normally comes from
  a fresh Ed25519 keypair that co-signs its creation. Here their addresses are derived from the
  authority and a text seed (`createAccountWithSeed`), so the authority's signature is the only
  one needed.
- **Small writes.** The loader refuses an instruction with more than 1,232 bytes of data, the
  old packet size, even inside an 8,192-byte v2 transaction. The binary is uploaded 1,200 bytes
  at a time, and each of those transactions is about 4,900 bytes because the ML-DSA-44
  signature and public key take 3,734.

### Moving an existing program to an ML-DSA-44 authority

A program deployed the usual way can be handed over with the Solana CLI. The flag is needed
because the CLI cannot produce the new authority's signature:

```bash
solana -u https://edgenet.solana.com program set-upgrade-authority <PROGRAM_ID> --new-upgrade-authority <ML_DSA_ADDRESS> --skip-new-upgrade-authority-signer-check
```

After that, `solana program deploy` and `anchor deploy` no longer work for the program; use
`upgradeProgram` from `src/loader.ts`.

## Project layout

```text
program/        the versioned program (Rust, no framework)
build.sh        builds build/v1.so and build/v2.so
src/loader.ts   loader instructions, v2 sending, reading program state
demo.ts         the demo
```

## Notes

- **Experimental web3.js.** `package.json` pins an exact snapshot,
  `@solana/web3.js@4.0.0-experimental-20261223183733`, which provides `TransactionV2` and
  `MlDsa44Keypair`.
- **The seed is the key.** `authority-seed.json` holds the 32-byte seed of the upgrade
  authority, unencrypted. It is ignored by git. Whoever has it controls every program the demo
  deployed.
- **Upgrades must fit.** The demo deploys with no spare room, so a new version cannot be
  larger than the first. Both versions here are the same size.
- **Leftovers.** Each run leaves a small program on edgenet. Nothing closes it.
