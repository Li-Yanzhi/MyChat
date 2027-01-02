use super::*;

#[test]
fn replacing_email_requires_original_session_and_invalidates_previous_reset() {
    let token = key();
    let mut rec = json!({"email":"old@example.com","emailReset":{"hash":digest(&key())},
        "bindEmail":{"session":"this","email":"new@example.com","hash":digest(&token),"until":100}});
    let p = json!({"emailcode":token});
    assert!(confirm_email(&mut rec, "other", &p, 99).is_err());
    assert!(confirm_email(&mut rec, "this", &p, 100).is_err());
    assert_eq!(rec["email"], "old@example.com");
    confirm_email(&mut rec, "this", &p, 99).unwrap();
    assert_eq!(rec["email"], "new@example.com");
    assert!(rec["emailReset"].is_null());
    assert!(confirm_email(&mut rec, "this", &p, 99).is_err());
}

#[test]
fn email_recovery_requires_a_fresh_totp_and_keeps_the_factor() {
    let otp = BASE32_NOPAD.encode(b"12345678901234567890");
    let token = key();
    let backup = key();
    let mut rec = json!({"otp":otp,"codes":[digest(&backup)],"email":"user@example.com",
        "emailReset":{"hash":digest(&token),"until":120},"bindEmail":{"until":123}});
    for code in ["", &backup] {
        assert!(recover_by_email(&mut rec, &json!({"emailcode":token,"code":code}), 59).is_err());
    }
    let params = json!({"emailcode":token, "code":"287082"});
    assert!(recover_by_email(&mut rec, &params, 120).is_err());
    recover_by_email(&mut rec, &params, 59).unwrap();
    assert_eq!(rec["otp"], otp);
    assert_eq!(rec["codes"], json!([digest(&backup)]));
    assert!(!verify(&mut rec, "287082", 59));
    assert!(rec["bindEmail"].is_null());
    assert!(rec["emailReset"].is_null());
}

#[test]
fn email_challenges_are_single_use_and_purpose_bound() {
    let token = key();
    let mut rec = json!({"email":"a@example.com", "bindEmail":{"hash":digest(&token),"until":100}});
    let p = json!({"emailcode":token});
    assert!(recover_by_email(&mut rec, &p, 99).is_err());
    rec["emailReset"] = rec["bindEmail"].take();
    assert!(recover_by_email(&mut rec, &p, 100).is_err());
    recover_by_email(&mut rec, &p, 99).unwrap();
    assert!(recover_by_email(&mut rec, &p, 99).is_err());
    assert!(address("a@example.com\r\nBcc:bad@example.com").is_err());
}

#[test]
fn history_is_bounded_and_only_tracks_network_prefixes() {
    let mut rec = json!({});
    assert!(!log_entry(&mut rec, "register", "Edge", "192.0.2.11"));
    assert!(!log_entry(&mut rec, "login", "Edge", "192.0.2.178"));
    assert!(log_entry(&mut rec, "login", "Firefox", "192.0.2.178"));
    assert!(log_entry(&mut rec, "login", "Firefox", "2001:db8::1"));
    for _ in 0..23 {
        assert!(!log_entry(&mut rec, "login", "Firefox", "2001:db8::ff"));
    }
    assert_eq!(arr(&rec["history"]).len(), 20);
    assert_eq!(rec["history"][0]["network"], "2001:db8:0::/48");
    assert!(rec["alert"].is_string());
}
