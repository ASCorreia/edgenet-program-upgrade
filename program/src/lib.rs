//! The smallest program that can show an upgrade: it reports its own version.
//!
//! Any instruction returns one byte of return data, the version, and logs it.
//! The default build is version 1; `--features v2` builds version 2.

use solana_program::{
    account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, msg,
    program::set_return_data, pubkey::Pubkey,
};

pub const VERSION: u8 = if cfg!(feature = "v2") { 2 } else { 1 };

entrypoint!(process_instruction);

pub fn process_instruction(_program_id: &Pubkey, _accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    msg!("version {}", VERSION);
    set_return_data(&[VERSION]);
    Ok(())
}
