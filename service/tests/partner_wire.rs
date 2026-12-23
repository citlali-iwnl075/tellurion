//! Contract checks only. No database or provider connections.
#[allow(dead_code)]
#[path = "../src/wire.rs"]
mod wire;

use serde_json::{from_value, json, to_value};
use wire::{CreatePartner, DeletePartner, EventKind, Partner, PatchPartner, UsageRow};

#[test]
fn partner_writes_exclude_credentials_and_require_versioned_edits() {
    let mut create = json!({
        "requestId": "new", "name": "Example", "brand": "custom",
        "baseUrl": "https://example.org/v1", "models": ["m"],
        "defaultModel": "m", "efforts": []
    });
    let input = from_value::<CreatePartner>(create.clone()).unwrap();
    assert!(input.default_effort.is_none());
    create["apiKey"] = json!("synthetic-marker");
    assert!(from_value::<CreatePartner>(create).is_err());

    let mut edit = json!({"requestId": "edit"});
    assert!(from_value::<PatchPartner>(edit.clone()).is_err());
    assert!(from_value::<DeletePartner>(edit.clone()).is_err());
    edit["expectedRevision"] = json!(1);
    assert!(from_value::<DeletePartner>(edit.clone()).is_ok());
    edit["efforts"] = json!([]);
    let patch = from_value::<PatchPartner>(edit.clone()).unwrap();
    assert_eq!(patch.efforts, Some(vec![]));
    assert_eq!(patch.models, None);
    edit["apiKey"] = json!("synthetic-marker");
    assert!(from_value::<PatchPartner>(edit).is_err());
}

#[test]
fn old_partner_and_usage_shapes_are_stable_and_new_fields_round_trip() {
    let mut p = json!({
        "id":"codex", "name":"Codex", "provider":"openai",
        "avatar":"openai", "model":null, "effort":null
    });
    let mut u = json!({
        "partnerId":"codex", "teamId":null, "channelId":"general", "channelKind":"team",
        "window":null, "day":"2026-12-17",
        "model":null, "billing":"subscription", "input":1, "output":2,
        "cacheRead":null, "runs":1
    });
    for extended in [false, true] {
        if extended {
            p = json!({
                "id":"custom-fixture", "name":"Example", "provider":"moonshot",
                "avatar":"moonshot", "model":"m", "effort":null, "kind":"api",
                "brand":"moonshot", "baseUrl":"https://example.org/v1",
                "models":["m"], "efforts":[], "revision":1
            });
            u["partnerId"] = p["id"].clone();
            u["provider"] = p["brand"].clone();
            u["billing"] = json!("api");
        }
        let partner = from_value::<Partner>(p.clone()).unwrap();
        let usage = from_value::<UsageRow>(u.clone()).unwrap();
        assert_eq!(to_value(partner).unwrap(), p);
        assert_eq!(to_value(usage).unwrap(), u);
    }
    assert_eq!(
        to_value(EventKind::PartnersChanged).unwrap(),
        "partnersChanged"
    );
}
