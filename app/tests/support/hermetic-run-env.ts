// Test runners must receive SCOPE_TEST_DATABASE_URL explicitly (STD-0004).
if (!process.env.SCOPE_TEST_DATABASE_URL) {
  throw new Error("SCOPE_TEST_DATABASE_URL is required; SCOPE_DATABASE_URL is never promoted into test configuration");
}
