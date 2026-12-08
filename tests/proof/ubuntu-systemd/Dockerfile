FROM ubuntu@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac
ENV DEBIAN_FRONTEND=noninteractive
ARG GIT_VERSION
ARG SSH_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends \
    systemd-sysv udev dbus-user-session uidmap iproute2 kmod apparmor apparmor-utils \
    python3 gcc libc6-dev util-linux e2fsprogs ca-certificates curl xz-utils \
    iptables slirp4netns postgresql-16 postgresql-client-16 \
    "git=${GIT_VERSION}" "openssh-client=${SSH_VERSION}" && rm -rf /var/lib/apt/lists/*
COPY modules/modules /lib/modules
COPY kernel /boot/vmlinuz-virt
COPY sandboxd sandboxfs /usr/bin/
COPY shared-authority.service /etc/systemd/system/crew-owned-shared-authority.service
COPY shared-authority.py /opt/crew-owned-proof/shared-authority.py
COPY payload /
COPY accounts.py rootless.py workspace-filesystem.py service_inventory.py capture-files.py temporal.py container.tar /opt/crew-owned-proof/
RUN printf '#!/bin/sh\nset -eu\nmount --make-rshared /\nexec /sbin/init\n' > /init && chmod 0755 /init /usr/bin/sandboxd /usr/bin/sandboxfs \
    && for directory in /lib/modules/*; do depmod -a "${directory##*/}"; done \
    && printf '[Unit]\nDescription=Owned Gondolin control agent\nAfter=systemd-udev-trigger.service\n[Service]\nType=simple\nExecStart=/usr/bin/sandboxd\n[Install]\nWantedBy=multi-user.target\n' > /etc/systemd/system/sandboxd.service \
    && systemctl enable sandboxd.service crew-owned-shared-authority.service \
    && ln -sf /dev/null /etc/systemd/system/serial-getty@ttyAMA0.service \
    && rm -f /etc/machine-id /var/lib/dbus/machine-id && touch /etc/machine-id \
    && dpkg-query -W > /opt/crew-owned-proof/packages.tsv
