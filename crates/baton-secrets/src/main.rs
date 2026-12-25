use futures_lite::future::block_on;
use secret_service::{EncryptionType, SecretService};
use std::collections::HashMap;
use std::env;
use std::io::{self, Read, Write};
use zeroize::Zeroizing;

const APP_ATTR: &str = "baton";
const LABEL: &str = "Baton connection";
const MAX_SECRET_BYTES: usize = 256 * 1024;

fn valid_id(id: &str) -> bool {
    let is_base = |s: &str| {
        let b = s.as_bytes();
        !b.is_empty()
            && b.len() <= 60
            && b.iter()
                .all(|c| c.is_ascii_alphanumeric() || *c == b'-' || *c == b'_')
    };
    if is_base(id) {
        return true;
    }
    // Multipart grammar from core/connections/secrets.ts: "<base>.<12-hex-tag>.<index>"
    let mut parts = id.split('.');
    let (Some(base), Some(tag), Some(idx), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    is_base(base)
        && tag.len() == 12
        && tag.bytes().all(|b| b.is_ascii_hexdigit())
        && !idx.is_empty()
        && idx.len() <= 3
        && idx.bytes().all(|b| b.is_ascii_digit())
}

fn attrs(id: &str) -> HashMap<&'static str, &str> {
    let mut m = HashMap::new();
    m.insert("application", APP_ATTR);
    m.insert("account", id);
    m
}

fn read_secret_stdin() -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let mut buf = Zeroizing::new(Vec::with_capacity(MAX_SECRET_BYTES + 1));
    if io::stdin()
        .take((MAX_SECRET_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return Err("failed to read secret from stdin");
    }
    if buf.len() > MAX_SECRET_BYTES {
        return Err("secret exceeds maximum allowed size");
    }
    Ok(buf)
}

async fn find_all_matching<'a>(
    ss: &'a SecretService<'a>,
    id: &str,
) -> Result<Vec<secret_service::Item<'a>>, &'static str> {
    let res = ss
        .search_items(attrs(id))
        .await
        .map_err(|_| "system keyring search failed")?;
    let mut found = res.unlocked;
    found.extend(res.locked);
    Ok(found)
}

fn unique<T>(mut items: Vec<T>) -> Result<Option<T>, &'static str> {
    if items.len() > 1 {
        return Err("duplicate keyring entries found for account");
    }
    Ok(items.pop())
}

async fn unlock(item: &secret_service::Item<'_>) -> Result<(), &'static str> {
    if item.is_locked().await.map_err(|_| "keyring item lock check failed")? {
        item.unlock().await.map_err(|_| "keyring item could not be unlocked")?;
    }
    Ok(())
}

async fn cmd_get(id: &str) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
    let ss = SecretService::connect(EncryptionType::Dh)
        .await
        .map_err(|_| "system keyring unavailable")?;
    let Some(item) = unique(find_all_matching(&ss, id).await?)? else {
        return Ok(None);
    };
    unlock(&item).await?;
    let secret = item.get_secret().await.map_err(|_| "keyring item read failed")?;
    Ok(Some(Zeroizing::new(secret)))
}

async fn cmd_set(id: &str, value: Zeroizing<Vec<u8>>) -> Result<(), &'static str> {
    let ss = SecretService::connect(EncryptionType::Dh)
        .await
        .map_err(|_| "system keyring unavailable")?;
    // Search all collections, including locked ones. Update only the exact item we found.
    let path = if let Some(item) = unique(find_all_matching(&ss, id).await?)? {
        unlock(&item).await?;
        item.set_secret(&value, "text/plain").await.map_err(|_| "system keyring update failed")?;
        item.item_path
    } else {
        let collection = ss
            .get_default_collection()
            .await
            .map_err(|_| "system keyring default collection unavailable")?;
        if collection.is_locked().await.map_err(|_| "system keyring lock check failed")? {
            collection.unlock().await.map_err(|_| "system keyring could not be unlocked")?;
        }
        collection
            .create_item(LABEL, attrs(id), &value, false, "text/plain")
            .await
            .map_err(|_| "system keyring rejected login")?
            .item_path
    };
    let saved = unique(find_all_matching(&ss, id).await?)?
        .ok_or("keyring entry missing after write")?;
    if saved.item_path != path {
        return Err("keyring entry changed during write");
    }
    // Verify exact read-back so silent truncation can never succeed.
    let read_back = Zeroizing::new(
        saved
            .get_secret()
            .await
            .map_err(|_| "system keyring read-back failed")?,
    );
    if read_back.as_slice() != value.as_slice() {
        return Err("system keyring read-back mismatch");
    }
    Ok(())
}

async fn cmd_drop(id: &str) -> Result<(), &'static str> {
    let ss = SecretService::connect(EncryptionType::Dh)
        .await
        .map_err(|_| "system keyring unavailable")?;
    if let Some(item) = unique(find_all_matching(&ss, id).await?)? {
        unlock(&item).await?;
        item.delete().await.map_err(|_| "system keyring delete failed")?;
    }
    // Confirm absence across all collections after deletion.
    let left = find_all_matching(&ss, id).await?;
    if !left.is_empty() {
        return Err("keyring entry still present after deletion");
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if args.len() != 2 {
        eprintln!("usage: baton-secrets <get|set|drop> <id> | --version");
        std::process::exit(2);
    }
    let cmd = args[0].as_str();
    let id = args[1].as_str();
    if !valid_id(id) {
        eprintln!("invalid account id");
        std::process::exit(2);
    }
    match cmd {
        "get" => match block_on(cmd_get(id)) {
            Ok(Some(secret)) => {
                let mut stdout = io::stdout().lock();
                if stdout.write_all(&secret).is_err() || stdout.flush().is_err() {
                    eprintln!("failed to write secret");
                    std::process::exit(1);
                }
            }
            Ok(None) => std::process::exit(44), // unambiguous "not found"
            Err(msg) => {
                eprintln!("{msg}");
                std::process::exit(1);
            }
        },
        "set" => {
            let secret = match read_secret_stdin() {
                Ok(s) => s,
                Err(msg) => {
                    eprintln!("{msg}");
                    std::process::exit(1);
                }
            };
            if let Err(msg) = block_on(cmd_set(id, secret)) {
                eprintln!("{msg}");
                std::process::exit(1);
            }
        }
        "drop" => {
            if let Err(msg) = block_on(cmd_drop(id)) {
                eprintln!("{msg}");
                std::process::exit(1);
            }
        }
        _ => {
            eprintln!("usage: baton-secrets <get|set|drop> <id> | --version");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn id_validation_is_strict() {
        assert!(valid_id("conn_1-abc"));
        assert!(valid_id("conn_1-abc.deadbeef1234.0"));
        assert!(valid_id("conn_1-abc.0123456789ab.12"));
        assert!(!valid_id(""));
        assert!(!valid_id("a/b"));
        assert!(!valid_id("a b"));
        assert!(!valid_id("conn_1-abc.short.0"));
        assert!(!valid_id("conn_1-abc.deadbeef1234.1000"));
        assert!(!valid_id(&"a".repeat(61)));
    }

    #[test]
    fn ambiguous_entries_fail_before_mutation() {
        assert_eq!(unique(Vec::<usize>::new()), Ok(None));
        assert_eq!(unique(vec![1]), Ok(Some(1)));
        assert!(unique(vec![1, 2]).is_err());
    }
}
