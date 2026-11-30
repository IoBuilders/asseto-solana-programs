use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use common::program_ids as constants;
use common::state::{AssetClassVersion, AssetConfiguration, Roles};
use common::{pda_seeds, require_functionality, require_not_paused, require_role, roles};
use transfer_hook::compliance::require_active;
use transfer_hook::state::MintCompliance;

use crate::creation::{record_new_hold, HoldTarget, NewHoldArgs};
use crate::events::ControllerHoldCreated;
use crate::registry::RegistryWriter;
use crate::state::{Hold, HoldPosition};

pub fn controller_create_hold<'info>(
    ctx: Context<'info, ControllerCreateHold<'info>>,
    hold_id: u64,
    amount: u64,
    expiration: i64,
    escrow: Pubkey,
    destination: Option<Pubkey>,
) -> Result<()> {
    require_role(
        ctx.accounts.authority_roles_pda.load()?,
        roles::ROLE_CONTROLLER,
    )?;
    require_not_paused(&ctx.accounts.mint.to_account_info())?;
    require_active(ctx.accounts.mint_compliance_pda.load()?)?;
    require_functionality(
        ctx.accounts.asset_class_version_pda.load()?,
        common::functionalities::HOLD_CREATE_HOLD,
    )?;

    let target = HoldTarget {
        mint: ctx.accounts.mint.key(),
        token_account: ctx.accounts.token_account.key(),
        balance: ctx.accounts.token_account.amount,
        account_compliance_pda: &ctx.accounts.token_account_compliance_pda,
    };

    let held_amount = record_new_hold(
        target,
        &mut ctx.accounts.hold_position,
        ctx.bumps.hold_position,
        &mut ctx.accounts.hold_record,
        ctx.bumps.hold_record,
        &NewHoldArgs {
            hold_id,
            amount,
            expiration,
            escrow,
            destination,
        },
    )?;

    RegistryWriter {
        registry_writer: &ctx.accounts.registry_writer,
        bump: ctx.bumps.registry_writer,
        mint: &ctx.accounts.mint.to_account_info(),
    }
    .set_held_amount(
        &ctx.accounts.payer,
        &ctx.accounts.system_program,
        &ctx.accounts.token_account.to_account_info(),
        &ctx.accounts.token_account_compliance_pda,
        held_amount,
    )?;

    emit_cpi!(ControllerHoldCreated {
        mint: ctx.accounts.mint.key(),
        token_account: ctx.accounts.token_account.key(),
        hold_id,
        controller: ctx.accounts.authority.key(),
        escrow,
        destination,
        amount,
        expiration,
    });

    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(hold_id: u64)]
pub struct ControllerCreateHold<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    pub authority: Signer<'info>,

    #[account(
        seeds = [pda_seeds::ROLES, mint.key().as_ref(), authority.key().as_ref()],
        seeds::program = constants::ACCESS_CONTROL_PROGRAM_ID,
        bump = authority_roles_pda.load()?.bump,
    )]
    pub authority_roles_pda: AccountLoader<'info, Roles>,

    #[account(
        seeds = [pda_seeds::ASSET_CONFIGURATION, mint.key().as_ref()],
        seeds::program = constants::DEPLOY_PROGRAM_ID,
        bump = asset_configuration_pda.bump,
    )]
    pub asset_configuration_pda: Account<'info, AssetConfiguration>,

    #[account(
        seeds = [pda_seeds::MINT_COMPLIANCE, mint.key().as_ref()],
        seeds::program = constants::TRANSFER_HOOK_PROGRAM_ID,
        bump = mint_compliance_pda.load()?.bump,
    )]
    pub mint_compliance_pda: AccountLoader<'info, MintCompliance>,

    pub mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        token::mint = mint,
        token::token_program = token_program,
    )]
    pub token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: seeds verified; may be empty (nothing recorded). Owner and discriminator
    /// checked by transfer_hook::compliance::account_compliance; created/written by the
    /// transfer-hook::set_held_amount CPI.
    #[account(
        mut,
        seeds = [pda_seeds::ACCOUNT_COMPLIANCE, mint.key().as_ref(), token_account.key().as_ref()],
        seeds::program = constants::TRANSFER_HOOK_PROGRAM_ID,
        bump,
    )]
    pub token_account_compliance_pda: UncheckedAccount<'info>,

    #[account(
        init_if_needed,
        payer = payer,
        space = HoldPosition::DISCRIMINATOR.len() + HoldPosition::INIT_SPACE,
        seeds = [pda_seeds::HOLD_POSITION, mint.key().as_ref(), token_account.key().as_ref()],
        bump,
    )]
    pub hold_position: Box<Account<'info, HoldPosition>>,

    #[account(
        init,
        payer = payer,
        space = Hold::DISCRIMINATOR.len() + Hold::INIT_SPACE,
        seeds = [
            pda_seeds::HOLD,
            mint.key().as_ref(),
            token_account.key().as_ref(),
            &hold_id.to_le_bytes(),
        ],
        bump,
    )]
    pub hold_record: Box<Account<'info, Hold>>,

    #[account(
        seeds = [
            pda_seeds::ASSET_CLASS_VERSION,
            &asset_configuration_pda.asset_class_config_id.to_le_bytes(),
            &asset_configuration_pda.asset_class_version_id.to_le_bytes()
        ],
        seeds::program = constants::FACTORY_PROGRAM_ID,
        bump = asset_class_version_pda.load()?.bump,
    )]
    pub asset_class_version_pda: AccountLoader<'info, AssetClassVersion>,

    /// CHECK: Address verified by seeds/bump; signs the set_held_amount CPI, which
    /// accepts only this PDA.
    #[account(seeds = [pda_seeds::REGISTRY_WRITER], bump)]
    pub registry_writer: UncheckedAccount<'info>,

    /// CHECK: Address verified by constraint.
    #[account(address = constants::TRANSFER_HOOK_PROGRAM_ID)]
    pub transfer_hook_program: UncheckedAccount<'info>,

    pub token_program: Interface<'info, TokenInterface>,

    pub system_program: Program<'info, System>,
}
