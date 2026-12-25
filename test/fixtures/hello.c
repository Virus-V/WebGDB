// Tiny static Linux/riscv64 program, linked without libc.  It is the ELF
// fixture for the synthetic coredump tests and gives GDB symbols, locals, and
// a backtrace target.

static long
sys_write (long fd, const char *buf, long len)
{
  register long a0 asm ("a0") = fd;
  register long a1 asm ("a1") = (long) buf;
  register long a2 asm ("a2") = len;
  register long a7 asm ("a7") = 64; /* __NR_write */
  asm volatile ("ecall" : "+r" (a0) : "r" (a1), "r" (a2), "r" (a7) : "memory");
  return a0;
}

static void __attribute__ ((noreturn))
sys_exit (long code)
{
  register long a0 asm ("a0") = code;
  register long a7 asm ("a7") = 93; /* __NR_exit */
  asm volatile ("ecall" : : "r" (a0), "r" (a7) : "memory");
  __builtin_unreachable ();
}

static int
add_numbers (int a, int b)
{
  int sum = a + b;
  return sum;
}

void
_start (void)
{
  int x = 3;
  int y = 4;
  int z = add_numbers (x, y);
  const char message[] = "hello from riscv64 linux\n";
  const char ok[] = "sum is seven\n";

  sys_write (1, message, sizeof (message) - 1);
  if (z == 7)
    sys_write (1, ok, sizeof (ok) - 1);

  sys_exit (0);
}
