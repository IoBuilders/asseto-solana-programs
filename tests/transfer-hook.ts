import * as anchor from "@anchor-lang/core";
import { AnchorError, Program } from "@anchor-lang/core";
import { Keypair, PublicKey, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import { assert } from "chai";
import { deployMint } from "./program_helpers/deploy/deploy_instruction_helper";
import {
  extraAccountMetaListPda,
  accountCompliancePda,
  getAccountCompliance,
  getExtraAccountMetaEntries,
  getMintCompliance,
  mintCompliancePda,
  mintCompliancePdaWithBump,
} from "./program_helpers/transfer_hook/transfer_hook_pda_helper";
import { setAssetClassVersion } from "./program_helpers/factory/factory_pda_helper";
import { TRANSFER_HOOK_EXECUTE } from "./utils/functionalities";
import {
  DEACTIVATE_PROGRAM_ID,
  DEPLOY_PROGRAM_ID,
  FACTORY_PROGRAM_ID,
  FREEZE_PROGRAM_ID,
  HOLD_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TRANSFER_CONTROL_PROGRAM_ID,
} from "./utils/address_utils";
import { TransferHook } from "../target/types/transfer_hook";

// spl-tlv-account-resolution encodings: a literal pubkey entry has discriminator 0;
// a PDA of the hook itself has discriminator 1 and packs its seeds as
// `[1, len, ...bytes]` (literal) or `[3, index]` (account key).
const LITERAL_PUBKEY = 0;
const HOOK_PDA = 1;
const SEED_LITERAL = 1;
const SEED_ACCOUNT_KEY = 3;

// The SPL interface fixes indices 0–4; metalist entry `i` is hook account `5 + i`.
const FIRST_EXTRA_INDEX = 5;

// Version ids private to this suite so deploying against them can't collide with others.
const COMPLIANCE_ASSET_CLASS_CONFIG_ID = new anchor.BN(7_100);
const VERSION_WITHOUT_EXECUTE = new anchor.BN(1);
const VERSION_WITH_EXECUTE = new anchor.BN(2);

type Entry = Awaited<ReturnType<typeof getExtraAccountMetaEntries>>[number];

function literalSeed(bytes: string): number[] {
  return [SEED_LITERAL, bytes.length, ...Buffer.from(bytes)];
}

function entryAt(entries: Entry[], hookIndex: number): Entry {
  return entries[hookIndex - FIRST_EXTRA_INDEX];
}

function assertLiteral(entries: Entry[], hookIndex: number, expected: PublicKey, name: string) {
  const entry = entryAt(entries, hookIndex);
  assert.equal(entry.discriminator, LITERAL_PUBKEY, `index ${hookIndex} should be a literal pubkey`);
  assert.equal(
    new PublicKey(entry.addressConfig).toBase58(),
    expected.toBase58(),
    `index ${hookIndex} should be ${name}`
  );
}

function assertHookPda(entries: Entry[], hookIndex: number, seeds: number[], name: string) {
  const entry = entryAt(entries, hookIndex);
  assert.equal(entry.discriminator, HOOK_PDA, `index ${hookIndex} should be a PDA of the hook itself`);
  assertSeeds(entry, hookIndex, seeds, name);
}

function assertSeeds(entry: Entry, hookIndex: number, seeds: number[], name: string) {
  assert.deepEqual(
    Array.from(entry.addressConfig.slice(0, seeds.length)),
    seeds,
    `index ${hookIndex} should be seeded as ${name}`
  );
  assert.isTrue(
    entry.addressConfig.slice(seeds.length).every((byte) => byte === 0),
    `index ${hookIndex}: no further seeds should follow`
  );
}

describe("transfer-hook", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  let mint: PublicKey;

  beforeEach(async () => {
    ({ mint } = await deployMint());
  });

  describe("initialize_extra_account_meta_list", () => {
    it("initialize_extra_account_meta_list: declares 3 read-only extra accounts", async () => {
      const entries = await getExtraAccountMetaEntries(mint);
      assert.equal(entries.length, 3, "metalist should hold exactly 3 extra entries");
      assert.isTrue(
        entries.every((entry) => !entry.isSigner && !entry.isWritable),
        "every metalist entry should be read-only and non-signer"
      );
    });

    it("initialize_extra_account_meta_list: stores the mint's MintCompliance as a literal address", async () => {
      const entries = await getExtraAccountMetaEntries(mint);

      assertLiteral(entries, 5, mintCompliancePda(mint), "this mint's mint_compliance_pda");
    });

    it("initialize_extra_account_meta_list: no longer lists the deploy, factory, deactivate, freeze, transfer-control and hold programs", async () => {
      const entries = await getExtraAccountMetaEntries(mint);
      const literals = entries
        .filter((entry) => entry.discriminator === LITERAL_PUBKEY)
        .map((entry) => new PublicKey(entry.addressConfig).toBase58());

      assert.notInclude(literals, DEPLOY_PROGRAM_ID.toBase58(), "deploy program should not be in the metalist");
      assert.notInclude(literals, FACTORY_PROGRAM_ID.toBase58(), "factory program should not be in the metalist");
      assert.notInclude(literals, DEACTIVATE_PROGRAM_ID.toBase58(), "deactivate program should not be in the metalist");
      assert.notInclude(literals, FREEZE_PROGRAM_ID.toBase58(), "freeze program should not be in the metalist");
      assert.notInclude(
        literals,
        TRANSFER_CONTROL_PROGRAM_ID.toBase58(),
        "transfer-control program should not be in the metalist"
      );
      assert.notInclude(literals, HOLD_PROGRAM_ID.toBase58(), "hold program should not be in the metalist");
    });

    it("initialize_extra_account_meta_list: derives the per-token-account PDAs", async () => {
      const entries = await getExtraAccountMetaEntries(mint);

      assertHookPda(
        entries,
        6,
        [...literalSeed("account_compliance"), SEED_ACCOUNT_KEY, 1, SEED_ACCOUNT_KEY, 0],
        '["account_compliance", mint@1, source_token@0]'
      );
      assertHookPda(
        entries,
        7,
        [...literalSeed("account_compliance"), SEED_ACCOUNT_KEY, 1, SEED_ACCOUNT_KEY, 2],
        '["account_compliance", mint@1, destination_token@2]'
      );
    });

    it("initialize_extra_account_meta_list: bakes each mint's own addresses into its metalist", async () => {
      const { mint: otherMint } = await deployMint();
      const [entries, otherEntries] = await Promise.all([
        getExtraAccountMetaEntries(mint),
        getExtraAccountMetaEntries(otherMint),
      ]);

      assert.notEqual(
        new PublicKey(entryAt(entries, 5).addressConfig).toBase58(),
        new PublicKey(entryAt(otherEntries, 5).addressConfig).toBase58(),
        "index 5 should differ between two mints"
      );
      assertLiteral(otherEntries, 5, mintCompliancePda(otherMint), "the other mint's mint_compliance_pda");
    });
  });

  describe("initialize_extra_account_meta_list: MintCompliance", () => {
    async function deployAgainstVersion(versionId: anchor.BN, functionalities: number[]): Promise<PublicKey> {
      await setAssetClassVersion(COMPLIANCE_ASSET_CLASS_CONFIG_ID, versionId, { functionalities });
      const { mint: deployed } = await deployMint(
        {},
        { assetClassConfigId: COMPLIANCE_ASSET_CLASS_CONFIG_ID, assetClassVersionId: versionId }
      );
      return deployed;
    }

    it("initialize_extra_account_meta_list: creates the mint's MintCompliance record", async () => {
      const [, expectedBump] = mintCompliancePdaWithBump(mint);
      const record = await getMintCompliance(mint);

      assert.isNotNull(record, "mint_compliance PDA should exist after deploy_mint");
      assert.equal(record!.mint.toBase58(), mint.toBase58(), "record should store its mint");
      assert.equal(record!.version, 1, "record should carry layout version 1");
      assert.equal(record!.bump, expectedBump, "record should store its canonical bump");
      assert.equal(record!.deactivated, 0, "a fresh mint is not deactivated");
      assert.equal(record!.transferMode, 0, "a fresh mint has no transfer-control mode");
    });

    it("initialize_extra_account_meta_list: copies TRANSFER_HOOK_EXECUTE when the version enables it", async () => {
      const deployed = await deployAgainstVersion(VERSION_WITH_EXECUTE, [TRANSFER_HOOK_EXECUTE]);

      assert.equal((await getMintCompliance(deployed))!.transferHookExecuteEnabled, 1);
    });

    it("initialize_extra_account_meta_list: leaves TRANSFER_HOOK_EXECUTE off when the version does not enable it", async () => {
      const deployed = await deployAgainstVersion(VERSION_WITHOUT_EXECUTE, []);

      assert.equal((await getMintCompliance(deployed))!.transferHookExecuteEnabled, 0);
    });

    it("initialize_extra_account_meta_list: fails with ConstraintSeeds when not signed by deploy's asset_configuration PDA", async () => {
      const program = anchor.workspace.TransferHook as Program<TransferHook>;
      const fakeMint = Keypair.generate().publicKey;
      const impostor = Keypair.generate();

      try {
        await program.methods
          .initializeExtraAccountMetaList(true)
          .accountsStrict({
            payer: provider.wallet.publicKey,
            assetConfigurationPda: impostor.publicKey,
            extraAccountMetaList: extraAccountMetaListPda(fakeMint),
            mintCompliancePda: mintCompliancePda(fakeMint),
            mint: fakeMint,
            systemProgram: SYSTEM_PROGRAM_ID,
            rent: SYSVAR_RENT_PUBKEY,
          })
          .signers([impostor])
          .rpc({ commitment: "confirmed" });
        assert.fail("Expected ConstraintSeeds error but instruction succeeded");
      } catch (err) {
        assert.instanceOf(err, AnchorError, "error should be an AnchorError");
        assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
      }
    });
  });

  describe("set_deactivated", () => {
    it("set_deactivated: fails with ConstraintSeeds when not signed by deactivate's registry_writer PDA", async () => {
      const program = anchor.workspace.TransferHook as Program<TransferHook>;
      const impostor = Keypair.generate();

      try {
        await program.methods
          .setDeactivated()
          .accountsStrict({
            registryWriter: impostor.publicKey,
            mintCompliancePda: mintCompliancePda(mint),
            mint,
          })
          .signers([impostor])
          .rpc({ commitment: "confirmed" });
        assert.fail("Expected ConstraintSeeds error but instruction succeeded");
      } catch (err) {
        assert.instanceOf(err, AnchorError, "error should be an AnchorError");
        assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
      }
      assert.equal((await getMintCompliance(mint))!.deactivated, 0, "the flag should be untouched");
    });
  });

  describe("set_freeze", () => {
    it("set_freeze: fails with ConstraintSeeds when not signed by freeze's registry_writer PDA", async () => {
      const program = anchor.workspace.TransferHook as Program<TransferHook>;
      const impostor = Keypair.generate();
      const tokenAccount = Keypair.generate().publicKey;

      try {
        await program.methods
          .setFreeze(true, new anchor.BN(0))
          .accountsStrict({
            registryWriter: impostor.publicKey,
            payer: provider.wallet.publicKey,
            accountCompliancePda: accountCompliancePda(mint, tokenAccount),
            mint,
            tokenAccount,
            systemProgram: SYSTEM_PROGRAM_ID,
          })
          .signers([impostor])
          .rpc({ commitment: "confirmed" });
        assert.fail("Expected ConstraintSeeds error but instruction succeeded");
      } catch (err) {
        assert.instanceOf(err, AnchorError, "error should be an AnchorError");
        assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
      }
      assert.isNull(await getAccountCompliance(mint, tokenAccount), "no record should be created");
    });
  });

  describe("set_held_amount", () => {
    it("set_held_amount: fails with ConstraintSeeds when not signed by hold's registry_writer PDA", async () => {
      const program = anchor.workspace.TransferHook as Program<TransferHook>;
      const impostor = Keypair.generate();
      const tokenAccount = Keypair.generate().publicKey;

      try {
        await program.methods
          .setHeldAmount(new anchor.BN(1))
          .accountsStrict({
            registryWriter: impostor.publicKey,
            payer: provider.wallet.publicKey,
            accountCompliancePda: accountCompliancePda(mint, tokenAccount),
            mint,
            tokenAccount,
            systemProgram: SYSTEM_PROGRAM_ID,
          })
          .signers([impostor])
          .rpc({ commitment: "confirmed" });
        assert.fail("Expected ConstraintSeeds error but instruction succeeded");
      } catch (err) {
        assert.instanceOf(err, AnchorError, "error should be an AnchorError");
        assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
      }
      assert.isNull(await getAccountCompliance(mint, tokenAccount), "no record should be created");
    });
  });

  describe("transfer-control setters", () => {
    it("set_transfer_mode: fails with ConstraintSeeds when not signed by transfer-control's registry_writer PDA", async () => {
      const program = anchor.workspace.TransferHook as Program<TransferHook>;
      const impostor = Keypair.generate();

      try {
        await program.methods
          .setTransferMode(1)
          .accountsStrict({ registryWriter: impostor.publicKey, mintCompliancePda: mintCompliancePda(mint), mint })
          .signers([impostor])
          .rpc({ commitment: "confirmed" });
        assert.fail("Expected ConstraintSeeds error but instruction succeeded");
      } catch (err) {
        assert.instanceOf(err, AnchorError, "error should be an AnchorError");
        assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
      }
      assert.equal((await getMintCompliance(mint))!.transferMode, 0, "the mode should be untouched");
    });

    it("set_in_control_list: fails with ConstraintSeeds when not signed by transfer-control's registry_writer PDA", async () => {
      const program = anchor.workspace.TransferHook as Program<TransferHook>;
      const impostor = Keypair.generate();
      const tokenAccount = Keypair.generate().publicKey;

      try {
        await program.methods
          .setInControlList(true)
          .accountsStrict({
            registryWriter: impostor.publicKey,
            payer: provider.wallet.publicKey,
            accountCompliancePda: accountCompliancePda(mint, tokenAccount),
            mint,
            tokenAccount,
            systemProgram: SYSTEM_PROGRAM_ID,
          })
          .signers([impostor])
          .rpc({ commitment: "confirmed" });
        assert.fail("Expected ConstraintSeeds error but instruction succeeded");
      } catch (err) {
        assert.instanceOf(err, AnchorError, "error should be an AnchorError");
        assert.equal((err as AnchorError).error.errorCode.code, "ConstraintSeeds");
      }
      assert.isNull(await getAccountCompliance(mint, tokenAccount), "no record should be created");
    });
  });
});
