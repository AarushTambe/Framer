const slug = /^(?:@cf\/)?[A-Za-z0-9][A-Za-z0-9_.:/+@-]{0,295}$/;
const platform = /^[a-z][a-z0-9_-]{0,63}$/;

function object(value: unknown): Record<string,unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    return value as Record<string,unknown>;
}

function invalid(): never {
    throw new Error('Invalid FreeLLMAPI discovery artifact.');
}

/** Re-import catalogue data as advisory inventory, never as verified routes. */
export function reviewProviderInventory(value: unknown) {
    const report = object(value);
    const { models, configuredProviders, providerMetadata } = report;
    if (report.schemaVersion !== 1 || report.source !== 'freellmapi-local-metadata' ||
        !Array.isArray(models) || models.length > 1000 || !Array.isArray(configuredProviders) ||
        configuredProviders.length > 1000 || (providerMetadata !== 'reported' &&
        providerMetadata !== 'unavailable' && providerMetadata !== 'not-requested') ||
        (providerMetadata !== 'reported' && configuredProviders.length !== 0)) invalid();
    const seen = new Set<string>();
    const entries = models.map(raw => {
        const row = object(raw);
        const { id, reportedStatus, reportedOwner, platformHints } = row;
        if (typeof id !== 'string' || !slug.test(id) || seen.has(id) ||
            typeof reportedOwner !== 'string' || !platform.test(reportedOwner) ||
            typeof reportedStatus !== 'string' || !['ready','exhausted','needsKey','unknown'].includes(reportedStatus) ||
            !Array.isArray(platformHints) || platformHints.length > 64 ||
            platformHints.some(hint => typeof hint !== 'string' || !platform.test(hint)) ||
            row.dispatchEligible !== false || row.exactRoute !== null || row.cost !== 'unknown' || row.quota !== 'unknown') invalid();
        seen.add(id);
        return {id,reportedOwner,reportedStatus,platformHints:Object.freeze([...platformHints] as string[])};
    });
    const providers = new Set<string>();
    for (const raw of configuredProviders) {
        const row = object(raw);
        if (typeof row.platform !== 'string' || !platform.test(row.platform) || providers.has(row.platform) ||
            typeof row.enabledKeys !== 'number' || !Number.isSafeInteger(row.enabledKeys) || row.enabledKeys < 1) invalid();
        providers.add(row.platform);
    }
    return {entries,modelCount:entries.length,providerMetadata,configuredProviderCount:providers.size};
}
