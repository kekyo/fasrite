/* Run the ordinary test suite with only io_uring setup denied.
 * This restriction is inherited by child processes and cannot grant privileges.
 */
#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char** argv) {
    if (argc<3) return 2;
    // Allow the small probe and deny only queues of a given size or larger.
    int command=2;
    unsigned minimum=0;
    if (strcmp(argv[2],"--min-entries")==0) {
        if (argc<5) return 2;
        minimum=atoi(argv[3]);
        command=4;
    }
    // io_uring_setup takes a 32-bit count in a 64-bit seccomp argument.
    const unsigned entries=offsetof(struct seccomp_data,args[0])+(__BYTE_ORDER__==__ORDER_BIG_ENDIAN__?4:0);
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data,nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, entries),
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, minimum, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (atoi(argv[1]) & SECCOMP_RET_DATA)),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog filter={sizeof instructions/sizeof instructions[0],instructions};
    if (prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0) || prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&filter)) {
        perror("Cannot restrict io_uring");
        return 1;
    }
    execvp(argv[command],argv+command);
    perror("execvp");
    return 1;
}
