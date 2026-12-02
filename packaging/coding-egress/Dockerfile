FROM node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496
COPY --chown=0:0 --chmod=0444 package.json job-egress-proxy.ts job-egress-contract.ts job-egress-policy.ts webhook-target.ts job-egress-health.mjs /opt/crew/
COPY --chown=0:0 zod/ /opt/crew/node_modules/zod/
USER 65534:65534
WORKDIR /tmp
ENV CREW_EGRESS_PROXY=1 HOME=/tmp TMPDIR=/tmp NODE_OPTIONS= NODE_PATH=
HEALTHCHECK --interval=1s --timeout=2s --start-period=2s --retries=3 CMD ["/usr/local/bin/node", "/opt/crew/job-egress-health.mjs"]
ENTRYPOINT ["/usr/local/bin/node", "/opt/crew/job-egress-proxy.ts"]
