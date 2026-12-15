import { Module } from "@nestjs/common";
import { APP_CONFIG } from "../config/env";
import { TenantsModule } from "../tenants/tenants.module";
import { createEmbeddingProvider, EMBEDDING_PROVIDER } from "./embeddings";
import { KbController } from "./kb.controller";
import { KbEmbedJob } from "./kb-embed.job";
import { KbEmbedder } from "./kb-embedder";
import { KbRetriever } from "./kb-retriever";
import { KbService } from "./kb.service";

@Module({
  imports: [TenantsModule],
  controllers: [KbController],
  providers: [
    { provide: EMBEDDING_PROVIDER, inject: [APP_CONFIG], useFactory: createEmbeddingProvider },
    KbService,
    KbEmbedder,
    KbEmbedJob,
    KbRetriever,
  ],
  exports: [KbService, KbEmbedder, KbRetriever, EMBEDDING_PROVIDER],
})
export class KbModule {}
