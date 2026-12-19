export async function beginTurn() {
  throw new Error('local/lexy-host is only available on iOS.');
}

export async function request() {
  throw new Error('local/lexy-host is only available on iOS.');
}

export async function endTurn() {
  return true;
}
