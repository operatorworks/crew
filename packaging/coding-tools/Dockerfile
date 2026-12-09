FROM node@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496
COPY --chown=0:0 --chmod=0444 tool-launch.c checkout-launch.c quota-guard.h /tmp/crew-tool-build/
RUN ["cc", "-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wl,-z,relro,-z,now", "/tmp/crew-tool-build/tool-launch.c", "-o", "/usr/local/bin/crew-tool-launch"]
RUN ["chmod", "0555", "/usr/local/bin/crew-tool-launch"]
RUN ["cc", "-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wl,-z,relro,-z,now", "/tmp/crew-tool-build/checkout-launch.c", "-o", "/usr/local/bin/crew-checkout-launch"]
RUN ["chmod", "0555", "/usr/local/bin/crew-checkout-launch"]
RUN ["rm", "-rf", "/tmp/crew-tool-build"]
COPY --chown=0:0 --chmod=0444 tool.mjs /opt/crew-tool.mjs
COPY --chown=0:0 checkout/ /opt/crew-checkout/
USER 65534:65534
WORKDIR /workspace
ENV HOME=/home/job TMPDIR=/tmp NODE_OPTIONS= NODE_PATH=
RUN ["/usr/local/bin/node", "--check", "/opt/crew-tool.mjs"]
RUN ["/usr/local/bin/node", "--check", "/opt/crew-checkout/src/service/job-checkout-worker.ts"]
ENTRYPOINT ["/usr/local/bin/crew-tool-launch", "/usr/local/bin/node", "--disable-sigusr1", "/opt/crew-tool.mjs"]
CMD []
