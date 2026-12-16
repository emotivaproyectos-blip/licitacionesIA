# syntax=docker/dockerfile:1
FROM rust:1.100.1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN cargo fetch --locked
COPY src ./src
RUN cargo build --locked --release --bin licitia-api

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/licitia-api /usr/local/bin/licitia-api
USER 65532:65532
WORKDIR /tmp
ENV SERVER_HOST=0.0.0.0
EXPOSE 10000
CMD ["/bin/sh", "-c", "export SERVER_PORT=\"${PORT:-${SERVER_PORT:-10000}}\"; exec /usr/local/bin/licitia-api"]
