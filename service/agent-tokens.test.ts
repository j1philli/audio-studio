import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {AgentTokens} from './agent-tokens';
test('scoped agent credentials are hashed, expire and revoke without exposing themselves in connection lists', () => {
  const db = new Database(':memory:');
  let now = 100;
  try {
    const tokens = new AgentTokens(db, () => now),
      issued = tokens.issue({label: 'Editing agent', scopes: ['propose'], days: 1});
    expect(tokens.verify(issued.token)?.scopes).toEqual(['propose', 'read']);
    expect(JSON.stringify(tokens.list())).not.toContain(issued.token);
    expect(JSON.stringify(db.query('SELECT * FROM agent_connections').all())).not.toContain(issued.token);
    tokens.revoke(issued.connection.id);
    expect(tokens.verify(issued.token)).toBeNull();
    const next = tokens.issue({label: 'Temporary generator', scopes: ['generate'], days: 1});
    now += 86400000;
    expect(tokens.verify(next.token)).toBeNull();
    expect(tokens.verify('wrong')).toBeNull();
  } finally {
    db.close();
  }
});
