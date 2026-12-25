import { replay } from '../src/replay';

describe('replay', () => {
  const queues = { stripe: 'https://queue.example.test/stripe', github: 'https://queue.example.test/github' };
  const deps = (provider?: 'stripe' | 'github') => ({
    provider: jest.fn().mockResolvedValue(provider),
    queue: jest.fn(async (name: 'stripe' | 'github') => queues[name]),
    send: jest.fn().mockResolvedValue(undefined)
  });

  it.each([
    ['stripe', 'stripe#evt_example_0001'],
    ['github', 'github#digest']
  ] as const)('queues a stored %s delivery on its own queue', async (provider, key) => {
    const mocks = deps(provider);

    await replay(mocks, key);

    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith(queues[provider], key);
  });

  it('throws and queues nothing when the delivery is not stored', async () => {
    const mocks = deps();

    await expect(replay(mocks, 'stripe#missing')).rejects.toThrow('No stored delivery stripe#missing');
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
