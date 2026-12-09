//! Logs "draft ok" plus one byte of an embedded table, so a caller can see which build is live.
use solana_program::{account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, msg, program_error::ProgramError, pubkey::Pubkey};

const PREVIEW_ID: Option<Pubkey> = match option_env!("DRAFT_PROGRAM_ID") {
    Some(id) => Some(Pubkey::from_str_const(id)),
    None => None,
};

#[cfg(feature = "big")]
const TABLE_LEN: usize = 300_000;
#[cfg(not(feature = "big"))]
const TABLE_LEN: usize = 16;

static TABLE: [u8; TABLE_LEN] = {
    let mut t = [0u8; TABLE_LEN];
    let mut i = 0;
    while i < TABLE_LEN {
        t[i] = (i % 251) as u8 + 1;
        i += 1;
    }
    t
};

entrypoint!(process);

fn process(program_id: &Pubkey, _accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if PREVIEW_ID.is_some_and(|expected| expected != *program_id) {
        return Err(ProgramError::IncorrectProgramId);
    }
    let i = data.first().copied().unwrap_or(0) as usize * (TABLE_LEN / 256 + 1) % TABLE_LEN;
    msg!("0tx draft PR preview v2 (upgraded in place)");
    msg!("draft ok len={} byte={}", TABLE_LEN, TABLE[i]);
    Ok(())
}
