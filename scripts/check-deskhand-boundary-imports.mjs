import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ownRoot = fileURLToPath(new URL('../', import.meta.url));
const argument = process.argv.indexOf('--root');
const root = argument < 0 ? ownRoot : resolve(process.argv[argument + 1]);
const canonical = (path) => existsSync(path) ? realpathSync(path) : resolve(path);
const protectedRoot = canonical(join(root, 'src/service/deskhand'));
const behaviorSuites = new Set([
  'tests/service/deskhand-results/corpus.test.ts',
  'tests/service/deskhand-results/metadata.test.ts',
  'tests/service/deskhand-results/effects.test.ts',
].map((path) => canonical(join(root, path))));
const typeSpecimen = canonical(join(root, 'tests/service/deskhand-results.types.ts'));
const tests = new Set([...behaviorSuites, typeSpecimen, canonical(join(root, 'tests/service/deskhand-results/tooling.test.ts'))]);
const support = canonical(join(root, 'tests/service/deskhand-results/support.ts'));
const privateConsumers = new Set([...behaviorSuites, typeSpecimen, support]);
const brokerModules = new Set(['job-github.ts', 'job-broker-git.ts', 'job-publication-verification.ts'].map(path => canonical(join(root, 'src/service', path))));
const brokerWatchCollector = canonical(join(root, 'src/service/job-github-watch.ts'));
const brokerWorkerSupport = canonical(join(root, 'src/service/job-publication-verification.ts'));
const brokerWorkerSession = canonical(join(root, 'src/service/job-broker-worker-session.ts'));
const brokerWorkerSessionConsumers = new Set(['src/service/job-broker-worker.ts', 'src/service/job-push-read-worker.ts', 'src/service/job-watch-worker.ts', 'src/service/job-broker-worker-output.ts'].map(path => canonical(join(root, path))));
const brokerWorkerOutput = canonical(join(root, 'src/service/job-broker-worker-output.ts'));
const brokerWorkerOutputConsumers = new Set(['src/service/job-broker-worker.ts', 'src/service/job-push-read-worker.ts', 'src/service/job-watch-worker.ts'].map(path => canonical(join(root, path))));
const brokerArtifactsModule = canonical(join(root, 'src/service/job-broker-artifacts.ts'));
const brokerArtifactsConsumers = new Set(['src/service/job-broker.ts'].map(path => canonical(join(root, path))));
const checkoutImportModule = canonical(join(root, 'src/service/job-checkout-import.ts'));
const checkoutImportConsumers = new Set(['tests/service/job-checkout-import.test.ts', 'src/service/job-checkout-worker.ts'].map(path => canonical(join(root, path))));
const checkoutInstallModule = canonical(join(root, 'src/service/job-checkout-install.ts'));
const checkoutInstallConsumers = new Set(['src/service/job-runtime-checkout.ts', 'tests/service/job-checkout-install.test.ts', 'tests/proof/checkout-install-child.mts'].map(path => canonical(join(root, path))));
const producerContracts = new Set(['job-broker-completion-contract.ts', 'job-broker-artifact-contract.ts', 'job-checkout-source-contract.ts'].map(path => canonical(join(root, 'src/service', path))));
const runtimeDependentContracts = new Set(['job-effect-contract.ts', 'job-runtime-state.ts', 'job-runtime-contract.ts', 'job-runtime-checkout-contract.ts'].map(path => canonical(join(root, 'src/service', path))));
const brokerConsumers = new Set([
  'src/service/job-broker-worker.ts', 'src/service/job-push-read-worker.ts', 'src/service/job-watch-worker.ts', 'tests/service/job-github.test.ts', 'tests/service/job-github-fixture.ts', 'tests/service/job-broker-objects.test.ts', 'tests/service/job-git-network.test.ts',
  'tests/proof/job-publication.mts', 'tests/service/job-github-watch.test.ts',
].map(path => canonical(join(root, path))));
const brokerGitHubFixture = canonical(join(root, 'tests/service/job-github-fixture.ts'));
const brokerGitHubFixtureConsumers = new Set(['tests/service/job-github.test.ts', 'tests/service/job-publication-metadata-fixture.ts',
  'tests/service/job-metadata-readback-sql-fixture.ts', 'tests/service/job-github-watch.test.ts',
  'tests/service/recovery-github.test.ts', 'tests/service/recovery-github-store.test.ts'].map(path => canonical(join(root, path))));
const brokerProcessesModule = canonical(join(root, 'src/service/job-broker-processes.ts'));
const brokerProcessesConsumers = new Set(['src/service/job-broker.ts', 'tests/fixtures/job-broker-state.mts', 'tests/proof/broker-scope-guest.mts', 'tests/proof/broker-worker-guest.mts', 'tests/proof/broker-parent-child.mjs', 'tests/service/job-broker-launch.test.ts'].map(path => canonical(join(root, path))));
brokerProcessesConsumers.add(canonical(join(root, 'tests/proof/broker-push-read-worker-guest.mts')));
brokerProcessesConsumers.add(canonical(join(root, 'tests/proof/job-runtime/publication-fault.mts')));
brokerProcessesConsumers.add(canonical(join(root, 'src/service/job-broker-removal.ts')));
brokerProcessesConsumers.add(canonical(join(root, 'tests/proof/broker-read-removal-guest.mts')));
brokerProcessesConsumers.add(canonical(join(root, 'tests/proof/broker-original-preparation-guest.mts')));
brokerProcessesConsumers.add(canonical(join(root, 'tests/proof/broker-inventory-bound-guest.mts')));
brokerProcessesConsumers.add(canonical(join(root, 'tests/proof/broker-read-removal-lifetime-child.mts')));
const brokerStateModule = canonical(join(root, 'src/service/job-broker-state.ts'));
const brokerWatchJournalModule = canonical(join(root, 'src/service/job-watch-journal.ts'));
const brokerStateConsumers = new Set(['src/service/job-broker.ts', 'tests/fixtures/job-broker-state.mts', 'tests/proof/broker-worker-driver.mts', 'tests/proof/broker-worker-guest.mts'].map(path => canonical(join(root, path))));
for(const path of ['src/service/job-authority-import.ts','tests/proof/ubuntu-systemd/authority-adopt.mts','tests/proof/ubuntu-systemd/authority-initialize.mts'])brokerStateConsumers.add(canonical(join(root,path)));
const authorityImportEntrypoints=new Set(['src/service/job-authority-import.ts'].map(path=>canonical(join(root,path))));
brokerStateConsumers.add(canonical(join(root, 'src/service/job-broker-calls.ts')));
brokerStateConsumers.add(brokerWatchJournalModule);
brokerStateConsumers.add(canonical(join(root, 'src/service/job-broker-removal.ts')));
const brokerSettlementModule = canonical(join(root, 'src/service/job-broker-settlement.ts'));
const brokerSettlementConsumers = new Set(['src/service/job-broker.ts', 'tests/proof/broker-original-preparation-guest.mts'].map(path => canonical(join(root, path))));
const brokerSourcesModule = canonical(join(root, 'src/service/job-broker-sources.ts'));
const brokerSourcesConsumers = new Set(['src/service/job-broker.ts', 'src/service/job-broker-dispatch.ts', 'tests/service/job-broker-sources.test.ts'].map(path => canonical(join(root, path))));
brokerStateConsumers.add(brokerSettlementModule); brokerProcessesConsumers.add(brokerSettlementModule);
brokerStateConsumers.add(canonical(join(root, 'src/service/job-broker-sources.ts')));
const brokerRemovalModule = canonical(join(root, 'src/service/job-broker-removal.ts'));
const brokerRemovalConsumers = new Set(['src/service/job-broker-read-retirement.ts', 'src/service/job-broker-processes.ts', 'tests/proof/broker-read-removal-guest.mts',
  'tests/proof/broker-read-removal-lifetime-child.mts', 'tests/proof/broker-original-preparation-guest.mts', 'tests/proof/broker-publication-root-guest.mts'].map(path => canonical(join(root, path))));
const brokerOriginalArchiveFixture = canonical(join(root, 'tests/proof/broker-original-archive-guest.mts'));
for (const consumers of [brokerStateConsumers, brokerProcessesConsumers, brokerRemovalConsumers, brokerSettlementConsumers, brokerArtifactsConsumers]) consumers.add(brokerOriginalArchiveFixture);
const brokerSupervisor = canonical(join(root, 'src/service/job-broker.ts'));
const brokerSupervisorConsumers = new Set(['src/service/job-broker-service.ts', 'tests/fixtures/job-broker-state.mts', 'tests/service/job-broker-dispatch.test.ts'].map(path => canonical(join(root, path))));
const brokerCredentials = canonical(join(root, 'src/service/job-broker-credentials.ts'));
const brokerCandidates = canonical(join(root, 'src/service/job-broker-candidates.ts'));
const brokerCandidateConsumers = new Set(['src/service/job-broker.ts', 'src/service/job-broker-service.ts', 'tests/proof/candidate-allocator-guest.mts', 'tests/service/job-broker-candidates.test.ts'].map(path => canonical(join(root, path))));
const brokerCredentialConsumers = new Set(['src/service/job-broker.ts', 'src/service/job-broker-service.ts', 'tests/proof/broker-credentials-guest.mts', 'tests/proof/broker-ssh-guest.mts', 'tests/service/job-broker-credentials.test.ts'].map(path => canonical(join(root, path))));
const physicalStartModule = canonical(join(root, 'src/service/job-physical-start.ts'));
const physicalStartConsumers = new Set([
  'src/service/job-broker.ts', 'src/service/job-runtime.ts', 'src/service/job-runtime-checkout.ts', 'src/service/job-runtime-qualification.ts', 'src/service/job-runtime-service.ts', 'src/service/job-workspace-allocation.ts', 'tests/service/job-physical-start.test.ts', 'tests/service/job-watch-start.test.ts', 'tests/service/job-watch-controller.test.ts', 'tests/service/job-publication-read.test.ts', 'tests/service/job-publication-fetch.test.ts', 'tests/service/job-publication-checkout-fixture.ts', 'tests/service/job-publication-freeze-fixture.ts', 'tests/service/job-qualification-native-fixture.ts', 'tests/service/job-publication-commit-fixture.ts', 'tests/service/job-publication-push-fixture.ts', 'tests/service/recovery.test.ts',
].map(path => canonical(join(root, path))));
physicalStartConsumers.add(canonical(join(root, 'tests/service/job-push-read-claim-fixture.ts')));
physicalStartConsumers.add(canonical(join(root, 'tests/service/job-publication-metadata-fixture.ts')));
physicalStartConsumers.add(canonical(join(root, 'tests/service/job-metadata-readback-sql-fixture.ts')));
physicalStartConsumers.add(canonical(join(root, 'tests/proof/broker-qualified-history.mts')));
physicalStartConsumers.add(canonical(join(root, 'tests/proof/job-followup.mts')));
const brokerPublicationScopeModule = canonical(join(root, 'src/service/job-broker-publication-scopes.ts'));
const brokerPublicationScopeConsumers = new Set(['src/service/job-broker.ts'].map(path => canonical(join(root, path))));
brokerPublicationScopeConsumers.add(brokerStateModule);
for (const consumers of [brokerStateConsumers, brokerProcessesConsumers, brokerSourcesConsumers, physicalStartConsumers]) consumers.add(brokerPublicationScopeModule);
const brokerPublicationFixture=canonical(join(root,'tests/proof/broker-publication-root-guest.mts'));
for(const consumers of [brokerStateConsumers,brokerProcessesConsumers,brokerSourcesConsumers,brokerSettlementConsumers,brokerSupervisorConsumers,
  physicalStartConsumers,brokerPublicationScopeConsumers])consumers.add(brokerPublicationFixture);
const brokerDispatcher = canonical(join(root, 'src/service/job-broker-dispatch.ts'));
const brokerNativeModules = new Set(['job-broker-native-launch.ts', 'job-broker-native-output.ts'].map(path => canonical(join(root, 'src/service', path))));
const brokerNativeConsumers = new Set(['job-broker-dispatch.ts', 'job-broker-read-dispatch.ts'].map(path => canonical(join(root, 'src/service', path))));
for (const path of brokerNativeModules) brokerStateConsumers.add(path);
const brokerDispatchConsumers = new Set(['src/service/job-broker.ts', 'src/service/job-broker-service.ts', 'tests/proof/broker-dispatch-driver.mts', 'tests/service/job-broker-dispatch.test.ts'].map(path => canonical(join(root, path))));
const brokerRetirementModule = canonical(join(root, 'src/service/job-broker-read-retirement.ts'));
const brokerRetirementConsumers = new Set(['src/service/job-broker.ts'].map(path => canonical(join(root, path))));
for (const consumers of [brokerStateConsumers, brokerProcessesConsumers, physicalStartConsumers, brokerDispatchConsumers]) consumers.add(brokerRetirementModule);
const brokerReadDispatcher = canonical(join(root, 'src/service/job-broker-read-dispatch.ts'));
const brokerWatchDispatcher = canonical(join(root, 'src/service/job-watch-dispatch.ts'));
for(const consumers of [brokerStateConsumers,brokerProcessesConsumers,brokerDispatchConsumers,physicalStartConsumers,brokerCredentialConsumers,brokerNativeConsumers,brokerRemovalConsumers])consumers.add(brokerWatchDispatcher);
brokerDispatchConsumers.add(brokerReadDispatcher);
brokerProcessesConsumers.add(brokerReadDispatcher);
brokerStateConsumers.add(brokerReadDispatcher);
const brokerService = canonical(join(root, 'src/service/job-broker-service.ts'));
const brokerServiceConsumers = new Set(['src/service/job-broker-initialize.ts', 'tests/proof/broker-dispatch-driver.mts', 'tests/service/job-broker-api.test.ts'].map(path => canonical(join(root, path))));
brokerServiceConsumers.add(canonical(join(root,'tests/proof/broker-watch-driver.mts')));
const brokerWatchFaultFixture=canonical(join(root,'tests/proof/broker-watch-fault-child.mts'));
for(const consumers of [brokerStateConsumers,brokerProcessesConsumers,physicalStartConsumers,brokerNativeConsumers,brokerServiceConsumers,brokerRemovalConsumers])consumers.add(brokerWatchFaultFixture);
for (const consumers of [brokerProcessesConsumers, brokerStateConsumers, brokerCredentialConsumers, brokerCandidateConsumers, physicalStartConsumers]) consumers.add(brokerDispatcher);
for (const consumers of [brokerProcessesConsumers, brokerStateConsumers, physicalStartConsumers]) consumers.add(canonical(join(root, 'src/service/job-broker-service.ts')));
for (const consumers of [brokerSupervisorConsumers, brokerProcessesConsumers, brokerStateConsumers, brokerCredentialConsumers, brokerCandidateConsumers, physicalStartConsumers]) consumers.add(canonical(join(root, 'tests/proof/broker-dispatch-driver.mts')));
const inside = (path) => path === protectedRoot || path.startsWith(`${protectedRoot}${sep}`);
const configFile = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile);
if (configFile.error) throw new Error('boundary-config');
const config = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
const files = [];
function collect(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', '.next', 'coverage'].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) collect(path);
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) files.push(path);
  }
}
for (const directory of ['src', 'packages', 'clients', 'scripts', 'tests']) collect(join(root, directory));
const violations = [];
function report(path, kind) { violations.push({ file: relative(root, path), reason: kind }); }
for (const file of files) {
  const importer = canonical(file);
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function edge(specifier) {
    if (!ts.isStringLiteralLike(specifier)) return;
    const resolved = ts.resolveModuleName(specifier.text, file, config.options, ts.sys).resolvedModule?.resolvedFileName;
    const direct = specifier.text.startsWith('.') || isAbsolute(specifier.text) ? resolve(dirname(file), specifier.text) : undefined;
    const target = resolved ? canonical(resolved) : direct && existsSync(direct) ? canonical(direct) : undefined;
    if (!target) return;
    if (brokerModules.has(target) && !brokerConsumers.has(importer) && importer !== brokerWorkerSupport) report(file, 'broker-worker-only-edge');
    if (target === brokerWatchCollector && importer !== canonical(join(root, 'src/service/job-github.ts'))) report(file, 'broker-worker-only-edge');
    if (target === brokerWorkerSession && !brokerWorkerSessionConsumers.has(importer)) report(file, 'broker-worker-session-only-edge');
    if (target === brokerWorkerOutput && !brokerWorkerOutputConsumers.has(importer)) report(file, 'broker-worker-output-only-edge');
    if (target === brokerArtifactsModule && !brokerArtifactsConsumers.has(importer)) report(file, 'broker-artifacts-root-only-edge');
    if (target === checkoutImportModule && !checkoutImportConsumers.has(importer)) report(file, 'checkout-import-isolator-only-edge');
    if (target === checkoutInstallModule && !checkoutInstallConsumers.has(importer)) report(file, 'checkout-install-controller-only-edge');
    if (producerContracts.has(importer) && runtimeDependentContracts.has(target)) report(file, 'broker-producer-contract-runtime-cycle');
    if (brokerConsumers.has(target) && !(target === brokerGitHubFixture && brokerGitHubFixtureConsumers.has(importer))) report(file, 'broker-entry-only-edge');
    if (target === brokerProcessesModule && !brokerProcessesConsumers.has(importer)) report(file, 'broker-processes-only-edge');
    if (target === brokerRemovalModule && !brokerRemovalConsumers.has(importer)) report(file, 'broker-removal-only-edge');
    if (target === brokerSettlementModule && !brokerSettlementConsumers.has(importer)) report(file, 'broker-settlement-only-edge');
    if (target === brokerSourcesModule && !brokerSourcesConsumers.has(importer)) report(file, 'broker-sources-only-edge');
    if (target === brokerPublicationScopeModule && !brokerPublicationScopeConsumers.has(importer)) report(file, 'broker-publication-scope-only-edge');
    if (target === brokerRetirementModule && !brokerRetirementConsumers.has(importer)) report(file, 'broker-retirement-only-edge');
    if (target === brokerStateModule && !brokerStateConsumers.has(importer)) report(file, 'broker-state-only-edge');
    if(authorityImportEntrypoints.has(target))report(file,'authority-import-entry-only-edge');
    if (target === brokerWatchJournalModule && importer !== brokerStateModule) report(file, 'broker-watch-journal-root-only-edge');
    if (target === brokerSupervisor && !brokerSupervisorConsumers.has(importer)) report(file, 'broker-supervisor-only-edge');
    if (target === brokerCredentials && !brokerCredentialConsumers.has(importer)) report(file, 'broker-credential-only-edge');
    if (target === brokerCandidates && !brokerCandidateConsumers.has(importer)) report(file, 'broker-candidate-only-edge');
    if (target === physicalStartModule && !physicalStartConsumers.has(importer)) report(file, 'physical-service-only-edge');
    if (target === brokerDispatcher && !brokerDispatchConsumers.has(importer)) report(file, 'broker-dispatch-only-edge');
    if (target === brokerReadDispatcher && !brokerDispatchConsumers.has(importer)) report(file, 'broker-dispatch-only-edge');
    if (target === brokerWatchDispatcher && importer !== brokerSupervisor && importer !== canonical(join(root,'tests/service/job-broker-dispatch.test.ts'))) report(file,'broker-watch-dispatch-root-only-edge');
    if (brokerNativeModules.has(target) && !brokerNativeConsumers.has(importer)) report(file, 'broker-native-only-edge');
    if (target === brokerService && !brokerServiceConsumers.has(importer)) report(file, 'broker-service-only-edge');
    if (inside(target) && !inside(importer) && !privateConsumers.has(importer)) report(file, 'private-edge');
    if (target === support && !behaviorSuites.has(importer)) report(file, 'private-support-edge');
    if (tests.has(target) && !tests.has(importer)) report(file, 'private-test-edge');
  }
  function visit(node) {
    if (tests.has(importer) && (ts.isExportDeclaration(node) || ts.isExportAssignment(node) ||
      ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))) report(file, 'private-test-export');
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) edge(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) edge(node.argument.literal);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression) edge(node.moduleReference.expression);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === 'require') && node.arguments.length >= 1) edge(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
}
if (violations.length) {
  process.stderr.write(`${JSON.stringify({ violations })}\n`);
  process.exitCode = 1;
} else process.stdout.write(`${JSON.stringify({ boundary: 'private', files: files.length })}\n`);
