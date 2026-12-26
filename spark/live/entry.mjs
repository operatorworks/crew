if (process.env.OP_SPARK_E2E !== '1') {
  process.stderr.write('Spark live qualification requires OP_SPARK_E2E=1\n');
  process.exit(2);
}
await import('./paired.mjs');
