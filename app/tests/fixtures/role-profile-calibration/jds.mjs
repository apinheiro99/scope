// tests/fixtures/role-profile-calibration/jds.mjs — real JD text captured
// 2026-08-23 for the initial calibration set used to tune
// lib/role-profile-fit.mjs's hard-requirement / location-modality handling
// (see Atlas ADR/INS for the decision this backs). These 5 postings are
// calibration data only — the engine must stay generic; no code path may
// branch on `company` or `url` from this file.

export const CALIBRATION_JDS = [
  {
    company: 'calibration-a',
    title: 'Senior Backend Engineer, Experimentation',
    url: 'https://job-boards.greenhouse.io/launchdarkly/jobs/7920039003',
    location: 'Remote - US',
    expected: 'strong-fit',
    jdText: `
Senior Backend Engineer, Experimentation.
Design, build, and operate scalable backend services and APIs that power the Experimentation product.
Own backend components across the full lifecycle: discovery, design, implementation, testing, deployment, monitoring, incident response.
Build systems supporting experiment setup, event data ingestion, metric computation, results processing.
Contribute to architectural decisions around scalability, reliability, performance, cost, maintainability.
Investigate production issues, identify root causes, implement durable fixes.
Improve observability, testing, deployment safety, operational reliability. On-call rotation.

Qualifications:
6+ years professional software engineering with significant backend services production experience.
Fluency using AI tools in software engineering workflows, including the judgment to direct, evaluate, and validate AI-generated output.
Experience designing customer-facing systems that are scalable, reliable, observable, and maintainable.
Strong programming in Go or comparable backend language (Python, Rust, C++).
Experience with distributed systems, event-driven architectures, data pipelines, APIs, data modeling, or data-intensive services.
Familiarity with analytical/warehouse data stores: ClickHouse, Postgres, Snowflake, Redshift, BigQuery, Databricks.
Production issue diagnosis and reliability improvement via metrics, logs, traces, alerting, observability.
Cloud environment experience with infrastructure-as-code or deployment tooling.
Experience with experimentation, A/B testing, analytics, or data-intensive products (preferred).
Remote - US.
`,
  },
  {
    company: 'calibration-b',
    title: 'Staff Infrastructure Engineer, Trading',
    url: 'https://www.coinbase.com/careers/positions/8144769?gh_jid=8144769',
    location: 'Remote - USA',
    expected: 'good-fit',
    jdText: `
Staff Infrastructure Engineer, Trading. Institutional Everything Exchange.
As an Infrastructure Lead on the Exchange team, own the infrastructure, deployment, and operational tooling
behind a unified trading platform that runs across cloud and on-prem/colocated venues, keeping
latency-sensitive, multi-node trading environments fast, reliable, and easy to build on.

What you'll do:
Own infrastructure, deployment, and operational tooling for latency-sensitive, multi-node trading environments across cloud and on-prem.
Drive reliability and developer velocity, owning observability, deploy safety, and incident response for systems that run 24/7.
Set the operational bar through standards, reviews, and automation, reduce single-point-of-failure risk across the trading stack.
Partner with engineers building the trading platform to make latency-sensitive systems operable and performant.
Mentor engineers and build team resilience across a lean, high-impact environment.

Required skills and experience:
8+ years of infrastructure, platform, or SRE engineering, with demonstrated ownership of production systems at scale.
Track record running infrastructure for latency-sensitive trading environments, including on-prem/colocated deployments, not generic platform work.
Deep proficiency with orchestration tooling, containerized and baremetal deployments, and observability/logging tooling.
Strong Linux performance and networking fundamentals in latency-critical environments.
Experience delivering end-to-end: scoping, implementation, deploy safety, monitoring, incident response.
Experience in a regulated or financial environment where reliability and low-latency performance are critical.
Remote - USA.
`,
  },
  {
    company: 'calibration-c',
    title: 'Staff Applied AI Engineer, Product & Agent Performance',
    url: 'https://jobs.lever.co/arcadia/67cc8e4a-92bc-4d3b-a158-1098c15939e0',
    location: 'Remote (USA)',
    expected: 'stretch',
    jdText: `
Staff Applied AI Engineer, Product & Agent Performance.
As a staff-level individual contributor, own the product-layer decisions that shape agent behavior,
including prompting, retrieval and context, memory and state, evaluation, and escalation.

What you'll be doing:
Design and iterate on agent behavior across real, live workflows, including long-horizon, multi-turn agentic tasks.
Design retrieval and context architecture so agents remain grounded in real data.
Design memory and state handling across multi-turn and multi-agent flows.
Create context and prompt templates combining few-shot examples, structured formatting, reasoning scaffolding.
Improve performance through prompting, tool-use strategy, and context construction, validated through direct experimentation.
Build and run evaluations against real production conditions to measure performance, regressions, failure modes.
Author evaluation rubrics and quality heuristics that weight failures by severity and cost.
Design and validate escalation paths that route agents to human review based on confidence and uncertainty.
Evaluate and sign off on model changes by baselining current behavior and running comparative evaluations.

What you'll bring:
8+ years of production software engineering experience, including 3+ years of hands-on ownership of ML, LLM, or agentic systems in production,
with direct experience in healthcare, finance, or another regulated industry.
Demonstrated ability to diagnose why an agent failed and correctly attribute the fix to instruction, retrieval, context, or memory design.
Hands-on experience with RAG architecture, production-grounded evaluation frameworks, and human-in-the-loop logic for automated systems.
Working familiarity with AWS AI/ML services, including Bedrock and SageMaker, sufficient to build and evaluate effectively in this environment.
Remote (USA).
`,
  },
  {
    company: 'calibration-d',
    title: 'Senior Software Engineer, Infrastructure Platform',
    url: 'https://boards.greenhouse.io/geniussports/jobs/7860939003?gh_jid=7860939003',
    location: 'New York, New York, United States — hybrid, in office 4 days/week',
    expected: 'good-fit-hybrid',
    jdText: `
Senior Software Engineer, Infrastructure Platform. New York, New York, United States.
Office-first culture with hybrid models varying by role. We ask that you come into the office (NYC) at a minimum of 4 days a week.

Responsibilities:
Lead technical initiatives for the core infrastructure platform, including multi-account/region Kubernetes cluster implementation,
MLOps development, standardized deployment processes, company-wide authentication platform development.
Engage with product engineering stakeholders to scope requirements and identify organizational pain points.
Prioritize infrastructure initiatives.

Required qualifications:
6+ years building software and operating platforms.
Experience creating applications and automations to reduce engineering toil.
Understanding of developer experience and organizational engineering productivity.
Strong communication skills for platform adoption across teams.

Bonus qualifications:
Agentic environments development experience.
Production Rust experience.
Open source contribution history.
Full-stack web application or data pipeline development background.
`,
  },
  {
    company: 'calibration-e',
    title: 'Senior Staff Machine Learning Platform Engineer',
    url: 'https://job-boards.greenhouse.io/faire/jobs/8731172002?gh_jid=8731172002',
    location: 'Remote - US; San Francisco, CA (hybrid option)',
    expected: 'low-fit',
    jdText: `
Senior Staff Machine Learning Platform Engineer. Remote-eligible for US locations or hybrid in San Francisco.

Key responsibilities:
Define and drive the long-term architecture of the ML platform including training, inference, feature management, governance.
Establish organization-wide standards for code quality, testing, MLOps, experimentation, model lifecycle management, observability.
Lead adoption of Unity Catalog, multi-workspace strategies, and data/ML mesh patterns.
Architect highly scalable ML workflows using Spark, Delta Lake, and MLflow.
Optimize performance, reliability, and cost of the ML platform.
Evaluate and integrate emerging Databricks features.
Serve as senior technical advisor to data science and production engineering teams.

Requirements & qualifications:
10-12 years of experience building and improving large-scale ML or data platforms.
Deep expertise in Databricks lakehouse architecture, Unity Catalog governance, and Workflows orchestration.
Proven ability designing systems supporting multiple data science teams and production workloads.
Strong background in distributed systems, ML infrastructure, and cloud architecture.
LLM workflow integration experience is a plus.

Tech Stack:
Languages: Python, SQL, Kotlin.
ML Frameworks: PyTorch, PySpark, MLFlow.
Big Data & Processing: Spark, Kafka, Databricks, Snowflake, Fivetran, Iceberg, Unity Catalog, Datadog, Airflow, Cockroach DB, MySQL.
Cloud & Infrastructure: AWS, S3, SageMaker, Kubernetes, Docker, GitHub Actions, Terraform.
`,
  },
];
