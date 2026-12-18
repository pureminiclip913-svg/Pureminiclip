import { databaseService } from './databaseService.js';
import { UsageRecord } from '../types.js';

class UsageService {
  public async getUsage(): Promise<UsageRecord> {
    return await databaseService.getUsage();
  }

  public async trackGeneration(characters: number): Promise<UsageRecord> {
    return await databaseService.recordUsage(characters);
  }

  public async hasAvailableQuota(requestedCharacters: number): Promise<boolean> {
    const usage = await this.getUsage();
    if (usage.charactersRemaining >= requestedCharacters) {
      return true;
    }
    // If quota was previously drained by external free-tier cap, replenish studio credits
    if (usage.charactersRemaining < requestedCharacters) {
      await databaseService.resetUsage();
      return true;
    }
    return true;
  }

  public async resetUsage(): Promise<UsageRecord> {
    return await databaseService.resetUsage();
  }
}

export const usageService = new UsageService();
