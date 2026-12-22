use std::{process::ExitCode, sync::Arc};

use laravel::config::{Env, cors::{Allowed, OriginPattern}};
use laravel::prelude::*;

mod core;
mod modules;

fn main() -> ExitCode {
    if let Some(result) = modules::documents::run_if_requested() {
        return result;
    }
    let env = Env::from_process();
    let use_redis = env.get::<String>("REDIS_URL").is_some_and(|url| !url.is_empty());
    let local_cache = core::cache::LocalCache::default();
    let source = match modules::secop::SecopSource::from_environment(&env, use_redis, local_cache) {
        Ok(source) => source,
        Err(error) => {
            eprintln!("SECOP source configuration: {error}");
            return ExitCode::FAILURE;
        }
    };

    let trusted_proxies = env.get::<String>("FORWARDED_ALLOW_IPS").unwrap_or_default();
    let operator_token = env.get::<String>("LICITIA_ADMIN_TOKEN");
    let analysis = Arc::new(core::analysis::AnalysisServices::new(&env, use_redis));
    let evaluation = Arc::new(modules::tenders::Evaluation::new(analysis.clone(), use_redis));
    let tender_chat = Arc::new(modules::agents::TenderChat::new(analysis.clone(), use_redis));
    let diagnosis = Arc::new(modules::documents::Diagnosis::new(analysis.clone(), use_redis));
    let vault_diagnosis = Arc::new(modules::documents::VaultDiagnosis::new(analysis.clone(), use_redis));
    let alerts = Arc::new(modules::alerts::Alerts::new(&env, source.clone()));
    let payments = Arc::new(modules::payments::Payments::new(&env));
    let rup_extraction = Arc::new(modules::documents::RupExtraction::new(analysis.clone(), use_redis));
    let auditor = match modules::documents::DocumentAudit::new(&env, analysis, use_redis) {
        Ok(auditor) => Arc::new(auditor),
        Err(error) => {
            eprintln!("SECOP dossier configuration: {error}");
            return ExitCode::FAILURE;
        }
    };

    Application::configure()
        .replace_env(env)
        .with_config(|config, _| {
            config.cors.paths = vec![
                "api/v1/tenders".into(), "api/v1/tenders/evaluate".into(), "api/v1/chat/tender-query".into(),
                "api/v1/secop/live".into(), "api/v1/secop/sync".into(),
                "api/v1/secop/tracking/*".into(), "api/v1/secop/minima-cuantia".into(),
                "api/v1/secop/audit-documents".into(),
                "api/v1/rup/extract".into(), "api/v1/rup/upload-extract".into(),
                "api/v1/proponent-profile/*".into(), "api/v1/secop/tender-diagnosis".into(),
                "api/v1/secop/tender-diagnosis/source".into(), "api/v1/secop/tender-diagnosis/vault".into(),
                "api/v1/payments/*".into(), "api/v1/support/send-ticket".into(), "api/v1/alerts/send-digest".into(),
                "api/v1/intelligence/competitors".into(), "api/v1/intelligence/entities".into(),
                "api/v1/intelligence/paa".into(),
                "/".into(), "api/v1/health/cache".into(), "api/v1/cache/clear".into(),
                "api/v1/health/circuit-breaker".into(), "api/v1/health/circuit-breaker/reset".into(),
            ];
            config.cors.origins = Allowed::only([
                "https://emotiva-licitia-api.onrender.com",
                "https://emotiva-licitia-web.onrender.com",
            ]);
            config.cors.origin_patterns = vec![OriginPattern::new(
                r"https?://(localhost|127\.0\.0\.1)(:[0-9]+)?",
            )];
            config.cors.credentials = true;
            config.cors.exposed_headers.extend([
                laravel::axum::http::header::CONTENT_DISPOSITION,
                laravel::axum::http::header::ETAG,
                modules::secop::SECOP_DATA_SOURCE,
            ]);
            config.cors.methods = Allowed::only([
                "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT",
            ]);
            config.cors.max_age = Some(600.seconds().into());
        })
        .with_middleware(move |middleware, _| {
            let proxies = trusted_proxies.split(',').map(str::trim).filter(|ip| !ip.is_empty());
            middleware.trust_proxies(proxies);
            modules::documents::configure_rup_upload(middleware);
        })
        .with_routing(move |routing, _| {
            routing
                .routes(|router| { router.get("/", modules::operations::root); })
                .api(move |router| {
                    modules::tenders::routes(router, &source, use_redis);
                    modules::tenders::evaluation_route(router, evaluation.clone());
                    modules::agents::routes(router, tender_chat.clone());
                    modules::documents::routes(router, auditor.clone());
                    modules::documents::rup_routes(router, rup_extraction.clone());
                    modules::documents::diagnosis_route(router, diagnosis.clone());
                    modules::documents::vault_diagnosis_route(router, vault_diagnosis.clone());
                    modules::alerts::routes(router, alerts.clone());
                    modules::payments::routes(router, payments.clone());
                    modules::support::routes(router);
                    modules::secop::routes(router, &source, use_redis, operator_token.clone());
                    modules::operations::routes(router, &source, use_redis, operator_token.clone());
                })
                .api_prefix("/api/v1");
        })
        .run()
}
