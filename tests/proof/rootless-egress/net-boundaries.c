#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <linux/if_ether.h>
#include <linux/if_packet.h>
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#include <net/if.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
static void need(int ok,const char *why){if(!ok){fprintf(stderr,"network fixture invariant: %s errno=%d\n",why,errno);exit(1);}}
static void attr(struct nlmsghdr *message,int kind,const void *data,size_t length){
 struct rtattr *a=(struct rtattr *)((char *)message+NLMSG_ALIGN(message->nlmsg_len));a->rta_type=(unsigned short)kind;a->rta_len=(unsigned short)RTA_LENGTH(length);memcpy(RTA_DATA(a),data,length);message->nlmsg_len=NLMSG_ALIGN(message->nlmsg_len)+RTA_ALIGN(a->rta_len);
}
static int route(int family,const char *gateway){
 int fd=socket(AF_NETLINK,SOCK_RAW|SOCK_CLOEXEC,NETLINK_ROUTE);need(fd>=0,"netlink socket");
 struct timeval timeout={.tv_sec=1};need(setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout))==0,"netlink timeout");
 struct {struct nlmsghdr h;struct rtmsg r;char data[128];} request={0};
 request.h.nlmsg_len=NLMSG_LENGTH(sizeof(struct rtmsg));request.h.nlmsg_type=RTM_NEWROUTE;request.h.nlmsg_flags=NLM_F_REQUEST|NLM_F_ACK|NLM_F_CREATE|NLM_F_EXCL;request.h.nlmsg_seq=1;
 request.r.rtm_family=(unsigned char)family;request.r.rtm_table=RT_TABLE_MAIN;request.r.rtm_protocol=RTPROT_STATIC;request.r.rtm_scope=RT_SCOPE_UNIVERSE;request.r.rtm_type=RTN_UNICAST;
 unsigned char address[16];need(inet_pton(family,gateway,address)==1,"gateway address");unsigned int index=if_nametoindex("eth0");need(index>0,"job interface");
 attr(&request.h,RTA_GATEWAY,address,family==AF_INET?4:16);attr(&request.h,RTA_OIF,&index,sizeof(index));
 struct sockaddr_nl kernel={.nl_family=AF_NETLINK};need(sendto(fd,&request,request.h.nlmsg_len,0,(struct sockaddr *)&kernel,sizeof(kernel))>0,"route request");
 char reply[8192];ssize_t size=recv(fd,reply,sizeof(reply),0);need(size>=(ssize_t)NLMSG_LENGTH(sizeof(struct nlmsgerr)),"route response");
 struct nlmsghdr *header=(struct nlmsghdr *)reply;need(header->nlmsg_type==NLMSG_ERROR,"route acknowledgement");int result=((struct nlmsgerr *)NLMSG_DATA(header))->error;close(fd);return result;
}
static void raw_denied(int family,int protocol){errno=0;int fd=socket(family,SOCK_RAW|SOCK_CLOEXEC,protocol);int saved=errno;if(fd>=0)close(fd);need(fd<0&&saved==EPERM,"raw socket did not return EPERM");}
int main(int argc,char **argv){
 need(argc==4,"mode gateway4 gateway6");
 if(strcmp(argv[1],"deny")==0){
  raw_denied(AF_INET,IPPROTO_ICMP);raw_denied(AF_INET6,IPPROTO_ICMPV6);raw_denied(AF_PACKET,htons(ETH_P_ALL));
  need(route(AF_INET,argv[2])==-EPERM,"IPv4 route creation not denied by capability boundary");need(route(AF_INET6,argv[3])==-EPERM,"IPv6 route creation not denied by capability boundary");
  puts("{\"raw4\":\"EPERM\",\"raw6\":\"EPERM\",\"packet\":\"EPERM\",\"route4\":\"EPERM\",\"route6\":\"EPERM\"}");return 0;
 }
 need(strcmp(argv[1],"diagnostic-route")==0,"unknown mode");
 need(route(AF_INET,argv[2])==0,"trusted diagnostic IPv4 route could not be installed");need(route(AF_INET6,argv[3])==0,"trusted diagnostic IPv6 route could not be installed");
 puts("{\"diagnosticRoutesInstalled\":true}");return 0;
}
