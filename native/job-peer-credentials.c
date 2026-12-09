#define _GNU_SOURCE
#include <stdio.h>
#include <inttypes.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int main(int argc,char **argv) {
  (void)argv;
  struct sockaddr_un address; socklen_t size=sizeof(address);
  struct ucred peer; socklen_t peer_size=sizeof(peer);
  int type=0; socklen_t type_size=sizeof(type);
  if(argc!=1 || getsockname(3,(struct sockaddr *)&address,&size)!=0 || address.sun_family!=AF_UNIX ||
     getsockopt(3,SOL_SOCKET,SO_TYPE,&type,&type_size)!=0 || type!=SOCK_STREAM ||
     getsockopt(3,SOL_SOCKET,SO_PEERCRED,&peer,&peer_size)!=0 || peer_size!=sizeof(peer) || peer.pid<=0) {
    fputs("{\"code\":\"unix_peer_unverified\"}\n",stderr);return 1;
  }
  printf("{\"pid\":%jd,\"uid\":%ju,\"gid\":%ju}\n",(intmax_t)peer.pid,(uintmax_t)peer.uid,(uintmax_t)peer.gid);
  return fflush(stdout)==0?0:1;
}
