FROM node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496
COPY --chown=0:0 --chmod=0444 tool.mjs /opt/crew-tool.mjs
USER 65534:65534
WORKDIR /workspace
ENV HOME=/home/job TMPDIR=/tmp NODE_OPTIONS= NODE_PATH=
RUN ["/usr/local/bin/node", "--check", "/opt/crew-tool.mjs"]
ENTRYPOINT ["/usr/local/bin/node", "--disable-sigusr1", "/opt/crew-tool.mjs"]
